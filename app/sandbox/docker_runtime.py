"""Docker container sandbox runtime implementing isolated, non-root execution."""

import asyncio
import os
import tempfile
import time
from typing import Optional

from app.core.errors import AURAError
from app.core.logging import logger
from app.sandbox.base import SandboxRuntime
from app.sandbox.spec import ExecutionResult, SandboxConfig

try:
    import docker
    from docker.errors import ImageNotFound
except ImportError:
    docker = None
    ImageNotFound = Exception


class DockerSandboxRuntime(SandboxRuntime):
    """
    Ephemeral container execution runtime leveraging Docker daemon.
    Enforces non-root privilege, read-only rootfs, disabled networking,
    strict resource quotas, and isolated workspace mounts.
    """

    def __init__(self) -> None:
        self._client: Optional["docker.DockerClient"] = None

    def _get_client(self) -> "docker.DockerClient":
        if docker is None:
            raise AURAError("Docker SDK is not installed.")
        if self._client is None:
            self._client = docker.from_env(timeout=5)
        return self._client

    def is_available(self) -> bool:
        """Check if Docker daemon is running and responsive."""
        if docker is None:
            return False
        try:
            client = self._get_client()
            return bool(client.ping())
        except Exception as e:
            logger.debug("Docker daemon ping failed (error type: %s).", type(e).__name__)
            return False

    @staticmethod
    def _read_bounded_log(stream, max_bytes: int) -> tuple[bytes, bool]:
        """Read a Docker log stream without buffering more than the configured limit."""
        chunks = bytearray()
        truncated = False
        iterator = iter((bytes(stream),)) if isinstance(stream, (bytes, bytearray)) else iter(stream)
        try:
            for chunk in iterator:
                if not chunk:
                    continue
                remaining = max_bytes - len(chunks)
                if remaining <= 0:
                    truncated = True
                    break
                chunks.extend(chunk[:remaining])
                if len(chunk) > remaining:
                    truncated = True
                    break
        finally:
            close = getattr(stream, "close", None)
            if close is not None:
                try:
                    close()
                except Exception:
                    pass
        return bytes(chunks), truncated

    def _execute_sync(self, command_args: list[str], cfg: SandboxConfig) -> ExecutionResult:
        """Execute container synchronously in dedicated thread worker."""
        client = self._get_client()
        os.makedirs(cfg.workspace_dir, mode=0o700, exist_ok=True)

        # Determine non-root container user matching workspace owner where supported
        container_user = cfg.user
        if os.name != "nt":
            try:
                st = os.stat(cfg.workspace_dir)
                host_uid = st.st_uid
                host_gid = st.st_gid
                # If host workspace owner is non-root, match container user to workspace owner
                if host_uid != 0 and (cfg.user is None or cfg.user == "1000:1000"):
                    container_user = f"{host_uid}:{host_gid}"
            except Exception as e:
                logger.debug("Could not inspect host workspace owner UID/GID (error type: %s).", type(e).__name__)

        volumes = {
            os.path.abspath(cfg.workspace_dir): {
                "bind": cfg.container_workspace_mount,
                "mode": "rw",
            }
        }

        # Convert cpu_quota to nano_cpus
        nano_cpus = int(cfg.cpu_quota * 1_000_000_000)

        container = None
        start_time = time.perf_counter()
        timed_out = False

        try:
            # Sandbox images are trusted local build artifacts; never pull an
            # unverified image implicitly before executing user workspace code.
            try:
                client.images.get(cfg.image)
            except ImageNotFound as exc:
                raise AURAError(
                    f"Sandbox image '{cfg.image}' is not available locally. Build it from "
                    "docker/coding_sandbox.Dockerfile or make a trusted image available locally; "
                    "Kuractus will not pull sandbox images automatically."
                ) from exc

            container = client.containers.create(
                image=cfg.image,
                command=command_args,
                volumes=volumes,
                working_dir=cfg.workdir,
                user=container_user,
                read_only=cfg.read_only_root,
                tmpfs={"/tmp": "rw,noexec,nosuid,nodev,size=64m"},
                network_mode="none" if cfg.network_disabled else "bridge",
                mem_limit=cfg.memory_limit,
                nano_cpus=nano_cpus,
                pids_limit=cfg.pids_limit,
                cap_drop=["ALL"],
                security_opt=["no-new-privileges:true"],
                environment=cfg.env,
                detach=True,
            )

            container.start()

            try:
                wait_res = container.wait(timeout=cfg.timeout_seconds)
                exit_code = wait_res.get("StatusCode", 0) if isinstance(wait_res, dict) else int(wait_res)
            except Exception as wait_err:
                logger.warning("Container wait exceeded timeout or failed (error type: %s).", type(wait_err).__name__)
                timed_out = True
                try:
                    container.kill()
                except Exception:
                    pass
                exit_code = -1

            duration_ms = (time.perf_counter() - start_time) * 1000.0

            # Collect stdout and stderr with strict length bounds
            try:
                stdout_stream = container.logs(stdout=True, stderr=False, stream=True)
                stderr_stream = container.logs(stdout=False, stderr=True, stream=True)
                raw_stdout, stdout_truncated = self._read_bounded_log(stdout_stream, cfg.max_output_bytes)
                raw_stderr, stderr_truncated = self._read_bounded_log(stderr_stream, cfg.max_output_bytes)
                truncated = stdout_truncated or stderr_truncated
            except Exception:
                raw_stdout, raw_stderr = b"", b""
                truncated = False

            stdout = raw_stdout.decode("utf-8", errors="replace")
            stderr = raw_stderr.decode("utf-8", errors="replace")

            meta: Dict[str, Any] = {"image": cfg.image, "container_id": container.id[:12]}
            if truncated:
                meta["truncated"] = True
                stdout += "\n... [Output truncated: exceeded max_output_bytes limit]"

            return ExecutionResult(
                exit_code=exit_code,
                stdout=stdout,
                stderr=stderr,
                timed_out=timed_out,
                duration_ms=round(duration_ms, 2),
                metadata=meta,
            )

        finally:
            if container is not None:
                try:
                    container.remove(force=True)
                except Exception as rem_err:
                    logger.warning("Error cleaning up ephemeral container (error type: %s).", type(rem_err).__name__)

    async def run_command(self, command: str, config: Optional[SandboxConfig] = None) -> ExecutionResult:
        """Execute shell command inside container."""
        cfg = config or SandboxConfig()
        if not await asyncio.to_thread(self.is_available):
            raise AURAError("Docker daemon is not available on this host.")

        command_args = ["sh", "-c", command]
        return await asyncio.to_thread(self._execute_sync, command_args, cfg)

    async def run_python(self, code: str, config: Optional[SandboxConfig] = None) -> ExecutionResult:
        """Execute inline Python code inside container via mounted script file."""
        cfg = config or SandboxConfig()
        if not await asyncio.to_thread(self.is_available):
            raise AURAError("Docker daemon is not available on this host.")

        os.makedirs(cfg.workspace_dir, mode=0o700, exist_ok=True)
        script_fd, host_script_path = tempfile.mkstemp(
            prefix=".sandbox_exec_",
            suffix=".py",
            dir=cfg.workspace_dir,
        )
        script_filename = os.path.basename(host_script_path)
        container_script_path = f"{cfg.container_workspace_mount}/{script_filename}"

        try:
            # mkstemp uses exclusive creation and restrictive permissions, so an
            # existing workspace symlink cannot redirect script contents to host files.
            with os.fdopen(script_fd, "w", encoding="utf-8") as f:
                script_fd = -1
                f.write(code)

            command_args = ["python", container_script_path]
            return await asyncio.to_thread(self._execute_sync, command_args, cfg)
        finally:
            if script_fd >= 0:
                try:
                    os.close(script_fd)
                except OSError:
                    pass
            if os.path.exists(host_script_path):
                try:
                    os.remove(host_script_path)
                except Exception:
                    pass
