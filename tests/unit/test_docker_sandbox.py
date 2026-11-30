"""Unit tests for Docker Sandbox specifications and runtime abstractions."""

import os
import stat
from unittest.mock import MagicMock

import pytest
from app.core.errors import AURAError
import app.sandbox.docker_runtime as docker_runtime_module
from app.sandbox.docker_runtime import DockerSandboxRuntime
from app.sandbox.mock_runtime import MockSandboxRuntime
from app.sandbox.spec import ExecutionResult, SandboxConfig
from app.sandbox.tools import SandboxPythonExecuteTool, SandboxShellExecuteTool, _get_default_runtime


def test_sandbox_config_hardened_defaults():
    """Verify default sandbox configuration enforces secure, unprivileged execution parameters."""
    cfg = SandboxConfig()
    assert cfg.user == "1000:1000"
    assert cfg.read_only_root is True
    assert cfg.network_disabled is True
    assert cfg.memory_limit == "512m"
    assert cfg.cpu_quota == 1.0
    assert cfg.pids_limit == 64
    assert cfg.workdir == "/workspace"
    assert cfg.container_workspace_mount == "/workspace"


def test_coding_sandbox_pytest_matches_development_lockfile():
    from pathlib import Path
    import re

    repository_root = Path(__file__).resolve().parents[2]
    lockfile = (repository_root / "requirements-dev.lock").read_text(encoding="utf-8")
    dockerfile = (repository_root / "docker" / "coding_sandbox.Dockerfile").read_text(encoding="utf-8")

    locked_pytest = re.search(r"(?m)^pytest==([^\s;]+)", lockfile)
    installed_pytest = re.search(r"(?m)^RUN pip install --no-cache-dir pytest==([^\s]+)$", dockerfile)

    assert locked_pytest is not None
    assert installed_pytest is not None
    assert installed_pytest.group(1) == locked_pytest.group(1)


@pytest.mark.asyncio
async def test_mock_sandbox_runtime_execution_and_custom_responses():
    """Verify MockSandboxRuntime handles commands, python execution, and custom simulated outputs."""
    runtime = MockSandboxRuntime()
    assert runtime.is_available() is True

    # 1. Default command execution
    res1 = await runtime.run_command("ls -la")
    assert res1.exit_code == 0
    assert "MockSandbox stdout" in res1.stdout
    assert len(runtime.invocations) == 1

    # 2. Default python execution
    res2 = await runtime.run_python("print(40 + 2)")
    assert res2.exit_code == 0
    assert "Executed successfully" in res2.stdout

    # 3. Custom registered failure response
    runtime.register_response(
        r"fail_command",
        ExecutionResult(exit_code=127, stdout="", stderr="command not found: fail_command"),
    )
    res_fail = await runtime.run_command("run fail_command now")
    assert res_fail.exit_code == 127
    assert "command not found" in res_fail.stderr

    # 4. Custom timeout response
    runtime.register_response(
        r"sleep_timeout",
        ExecutionResult(exit_code=-1, stdout="", stderr="Killed by SIGKILL", timed_out=True),
    )
    res_timeout = await runtime.run_command("sleep_timeout 100")
    assert res_timeout.timed_out is True
    assert res_timeout.exit_code == -1


@pytest.mark.asyncio
async def test_mock_sandbox_never_executes_pytest_on_the_host(tmp_path, monkeypatch):
    import subprocess
    from app.core.settings import settings

    (tmp_path / "test_untrusted.py").write_text("raise RuntimeError('must not execute')", encoding="utf-8")
    monkeypatch.setattr(settings, "AURA_WORKSPACE_ROOT", str(tmp_path))
    runtime = MockSandboxRuntime()

    def reject_host_execution(*args, **kwargs):
        raise AssertionError("mock sandbox attempted host process execution")

    monkeypatch.setattr(subprocess, "run", reject_host_execution)
    result = await runtime.run_command("pytest -q")

    assert result.exit_code == 0
    assert result.metadata.get("mock") is True
    assert "MockSandbox stdout" in result.stdout
    assert "real_pytest" not in result.metadata


def test_default_sandbox_runtime_probes_only_when_used(monkeypatch):
    from unittest.mock import Mock
    probe = Mock(return_value=False)
    monkeypatch.setattr(DockerSandboxRuntime, "is_available", probe)

    runtime = _get_default_runtime()

    assert isinstance(runtime, DockerSandboxRuntime)
    SandboxShellExecuteTool()
    SandboxPythonExecuteTool()
    probe.assert_not_called()
    assert runtime.is_available() is False
    probe.assert_called_once()


def test_docker_runtime_is_available_graceful():
    """Verify DockerSandboxRuntime.is_available() gracefully returns boolean without uncaught crashes."""
    runtime = DockerSandboxRuntime()
    # Should not throw unhandled exception regardless of whether daemon is running
    is_avail = runtime.is_available()
    assert isinstance(is_avail, bool)


def test_docker_runtime_preserves_private_workspace_permissions(tmp_path, monkeypatch):
    if os.name == "nt":
        pytest.skip("POSIX workspace mode bits are not available on Windows")

    workspace = tmp_path / "private-workspace"
    workspace.mkdir(mode=0o700)
    workspace.chmod(0o700)
    before_mode = stat.S_IMODE(workspace.stat().st_mode)

    container = MagicMock()
    container.id = "fake-container-id"
    container.wait.return_value = {"StatusCode": 0}
    container.logs.return_value = b""
    client = MagicMock()
    client.containers.create.return_value = container
    runtime = DockerSandboxRuntime()
    monkeypatch.setattr(runtime, "_get_client", lambda: client)

    result = runtime._execute_sync(["true"], SandboxConfig(workspace_dir=str(workspace)))

    assert result.exit_code == 0
    assert stat.S_IMODE(workspace.stat().st_mode) == before_mode == 0o700


def test_docker_runtime_mounts_bounded_tmpfs_for_readonly_rootfs(tmp_path, monkeypatch):
    container = MagicMock()
    container.id = "fake-container-id"
    container.wait.return_value = {"StatusCode": 0}
    container.logs.return_value = b""
    client = MagicMock()
    client.containers.create.return_value = container
    runtime = DockerSandboxRuntime()
    monkeypatch.setattr(runtime, "_get_client", lambda: client)

    result = runtime._execute_sync(["true"], SandboxConfig(workspace_dir=str(tmp_path)))

    assert result.exit_code == 0
    create_kwargs = client.containers.create.call_args.kwargs
    assert create_kwargs["read_only"] is True
    assert create_kwargs["tmpfs"] == {"/tmp": "rw,noexec,nosuid,nodev,size=64m"}


def test_docker_runtime_does_not_log_daemon_or_container_exception_text(tmp_path, monkeypatch):
    daemon_diagnostic = "private docker endpoint /run/user/1000/docker.sock"
    wait_diagnostic = "private wait response with workspace token"
    cleanup_diagnostic = "private container cleanup path"
    runtime = DockerSandboxRuntime()
    logger = MagicMock()
    monkeypatch.setattr(docker_runtime_module, "logger", logger)
    client = MagicMock()
    client.ping.side_effect = RuntimeError(daemon_diagnostic)
    monkeypatch.setattr(runtime, "_get_client", lambda: client)

    assert runtime.is_available() is False
    daemon_log = repr(logger.debug.call_args)
    assert "RuntimeError" in daemon_log
    assert daemon_diagnostic not in daemon_log

    container = MagicMock()
    container.id = "fake-container-id"
    container.wait.side_effect = RuntimeError(wait_diagnostic)
    container.logs.side_effect = [b"", b""]
    container.remove.side_effect = RuntimeError(cleanup_diagnostic)
    client.containers.create.return_value = container

    result = runtime._execute_sync(["true"], SandboxConfig(workspace_dir=str(tmp_path)))
    container_log = repr(logger.warning.call_args_list)

    assert result.timed_out is True
    assert "RuntimeError" in container_log
    assert wait_diagnostic not in container_log
    assert cleanup_diagnostic not in container_log


def test_docker_runtime_does_not_log_workspace_owner_exception_text(monkeypatch):
    if os.name == "nt":
        pytest.skip("Workspace owner inspection is not used on Windows")

    diagnostic = "private workspace mount /srv/customer-data"
    runtime = DockerSandboxRuntime()
    logger = MagicMock()
    monkeypatch.setattr(docker_runtime_module, "logger", logger)
    client = MagicMock()
    container = MagicMock()
    container.id = "fake-container-id"
    container.wait.return_value = {"StatusCode": 0}
    container.logs.return_value = b""
    client.containers.create.return_value = container
    monkeypatch.setattr(runtime, "_get_client", lambda: client)
    monkeypatch.setattr("app.sandbox.docker_runtime.os.makedirs", lambda *args, **kwargs: None)

    def fail_stat(path):
        raise PermissionError(diagnostic)

    monkeypatch.setattr("app.sandbox.docker_runtime.os.stat", fail_stat)

    result = runtime._execute_sync(["true"], SandboxConfig(workspace_dir="/private/workspace"))
    workspace_log = repr(logger.debug.call_args)

    assert result.exit_code == 0
    assert "PermissionError" in workspace_log
    assert diagnostic not in workspace_log


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tool_type", "input_data"),
    [
        (SandboxShellExecuteTool, {"command": "echo safe"}),
        (SandboxPythonExecuteTool, {"code": "print('safe')"}),
    ],
)
async def test_sandbox_tools_redact_runtime_exception_text(tool_type, input_data):
    diagnostic = "private docker socket /run/user/1000/docker.sock"

    class FailingRuntime:
        def is_available(self):
            return True

        async def run_command(self, command, config=None):
            raise RuntimeError(diagnostic)

        async def run_python(self, code, config=None):
            raise RuntimeError(diagnostic)

    result = await tool_type(runtime=FailingRuntime()).execute(input_data)

    assert result.success is False
    assert result.error == "Sandbox execution failed because the isolated runtime returned an internal error."
    assert diagnostic not in result.error
    assert result.metadata == {"error_category": "sandbox_error", "error_type": "RuntimeError"}


def test_docker_runtime_creates_workspace_with_private_permissions(tmp_path, monkeypatch):
    if os.name == "nt":
        pytest.skip("POSIX workspace mode bits are not available on Windows")

    workspace = tmp_path / "new-workspace"
    container = MagicMock()
    container.id = "fake-container-id"
    container.wait.return_value = {"StatusCode": 0}
    container.logs.return_value = b""
    client = MagicMock()
    client.containers.create.return_value = container
    runtime = DockerSandboxRuntime()
    monkeypatch.setattr(runtime, "_get_client", lambda: client)

    result = runtime._execute_sync(["true"], SandboxConfig(workspace_dir=str(workspace)))

    assert result.exit_code == 0
    assert stat.S_IMODE(workspace.stat().st_mode) == 0o700


def test_docker_runtime_never_pulls_missing_sandbox_image(tmp_path, monkeypatch):
    from app.sandbox import docker_runtime as docker_runtime_module

    class FakeImageNotFound(Exception):
        pass

    monkeypatch.setattr(docker_runtime_module, "ImageNotFound", FakeImageNotFound)
    client = MagicMock()
    client.images.get.side_effect = FakeImageNotFound("missing image")
    runtime = DockerSandboxRuntime()
    monkeypatch.setattr(runtime, "_get_client", lambda: client)

    with pytest.raises(AURAError, match="will not pull sandbox images automatically"):
        runtime._execute_sync(["true"], SandboxConfig(workspace_dir=str(tmp_path)))

    client.images.pull.assert_not_called()
    client.containers.create.assert_not_called()


def test_docker_runtime_reads_log_streams_only_to_output_limit(tmp_path, monkeypatch):
    class LargeLogStream:
        def __init__(self):
            self.chunks_yielded = 0
            self.closed = False

        def __iter__(self):
            for _ in range(1000):
                self.chunks_yielded += 1
                yield b"x" * 2048

        def close(self):
            self.closed = True

    stdout_stream = LargeLogStream()
    stderr_stream = LargeLogStream()
    container = MagicMock()
    container.id = "fake-container-id"
    container.wait.return_value = {"StatusCode": 0}
    container.logs.side_effect = [stdout_stream, stderr_stream]
    client = MagicMock()
    client.containers.create.return_value = container
    runtime = DockerSandboxRuntime()
    monkeypatch.setattr(runtime, "_get_client", lambda: client)

    result = runtime._execute_sync(
        ["true"],
        SandboxConfig(workspace_dir=str(tmp_path), max_output_bytes=1024),
    )

    assert result.exit_code == 0
    assert result.metadata.get("truncated") is True
    assert stdout_stream.chunks_yielded == 1
    assert stderr_stream.chunks_yielded == 1
    assert stdout_stream.closed and stderr_stream.closed
    assert all(call.kwargs.get("stream") is True for call in container.logs.call_args_list)
    assert len(result.stdout.encode("utf-8")) <= 1024 + 100
    assert len(result.stderr.encode("utf-8")) <= 1024


@pytest.mark.asyncio
async def test_run_python_uses_exclusive_private_temporary_script(tmp_path, monkeypatch):
    runtime = DockerSandboxRuntime()
    monkeypatch.setattr(runtime, "is_available", lambda: True)
    observed = {}

    def inspect_script(command_args, config):
        assert command_args[0] == "python"
        script_path = tmp_path / os.path.basename(command_args[1])
        observed["path"] = script_path
        observed["content"] = script_path.read_text(encoding="utf-8")
        observed["mode"] = stat.S_IMODE(script_path.stat().st_mode)
        return ExecutionResult(exit_code=0, stdout="ok", stderr="")

    monkeypatch.setattr(runtime, "_execute_sync", inspect_script)
    result = await runtime.run_python("print('private payload')", SandboxConfig(workspace_dir=str(tmp_path)))

    assert result.exit_code == 0
    assert observed["content"] == "print('private payload')"
    assert observed["path"].name.startswith(".sandbox_exec_")
    assert observed["path"].suffix == ".py"
    if os.name != "nt":
        assert observed["mode"] == 0o600
    assert not observed["path"].exists()
