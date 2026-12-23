"""Deterministic Governance Hooks Engine (PreToolUse, PostToolUse, PreStop)."""

from __future__ import annotations

import ast
import fnmatch
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess
import tempfile
import time
from typing import Any, Literal, Optional
import uuid

from pydantic import BaseModel, Field

from app.core.settings import resolve_hooks_config_path, settings

HookEvent = Literal["PreToolUse", "PostToolUse", "PreStop"]
HookKind = Literal["builtin", "pattern_block", "command"]
HookDecision = Literal["allow", "block"]

MAX_STOP_HOOK_RETRIES = 2
MAX_HOOK_OUTPUT_CHARS = 2_000
DEFAULT_HOOK_TIMEOUT_SECONDS = 15
MIN_HOOK_TIMEOUT_SECONDS = 1
MAX_HOOK_TIMEOUT_SECONDS = 60

_HOOK_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_SENSITIVE_FILENAMES = frozenset({
    ".env",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "credentials.json",
})
_DESTRUCTIVE_COMMAND_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("rm -rf /", re.compile(r"(?:^|\s)rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:/\s*$|/\*|/[^\s]*\s*$|~(?:/|\s|$))", re.IGNORECASE)),
    ("rm -rf ~", re.compile(r"(?:^|\s)rm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:/\s*$|/\*|~(?:/|\s|$))", re.IGNORECASE)),
    ("git push --force", re.compile(r"\bgit\s+push\b[^\n;|&]*(?:--force(?:-with-lease)?|\s-f\b)", re.IGNORECASE)),
    ("git reset --hard", re.compile(r"\bgit\s+reset\s+--hard\b", re.IGNORECASE)),
    ("Format-Volume", re.compile(r"\bFormat-Volume\b", re.IGNORECASE)),
    ("Remove-Item -Recurse -Force C:\\", re.compile(r"\bRemove-Item\b[^\n;|&]*-Recurse\b[^\n;|&]*-Force\b[^\n;|&]*[A-Za-z]:\\", re.IGNORECASE)),
    ("Remove-Item -Force -Recurse C:\\", re.compile(r"\bRemove-Item\b[^\n;|&]*-Force\b[^\n;|&]*-Recurse\b[^\n;|&]*[A-Za-z]:\\", re.IGNORECASE)),
)
_SECRET_REDACTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.DOTALL),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
)


class HookError(Exception):
    status_code = 400


class HookValidationError(HookError):
    status_code = 400


class HookNotFoundError(HookError):
    status_code = 404


class HookForbiddenError(HookError):
    status_code = 403


class HookConflictError(HookError):
    status_code = 409


class HookDefinition(BaseModel):
    id: str
    name: str
    description: str = ""
    event: HookEvent
    kind: HookKind
    tool_matcher: str = "*"
    path_glob: Optional[str] = None
    argument_regex: Optional[str] = None
    block_message: Optional[str] = None
    command: Optional[str] = None
    timeout_seconds: int = Field(default=DEFAULT_HOOK_TIMEOUT_SECONDS, ge=MIN_HOOK_TIMEOUT_SECONDS, le=MAX_HOOK_TIMEOUT_SECONDS)
    enabled: bool = True
    source: Literal["builtin", "custom"] = "custom"
    editable: bool = True
    deletable: bool = True


class HookContext(BaseModel):
    event: HookEvent
    tool_name: str = ""
    arguments: dict[str, Any] = Field(default_factory=dict)
    path: Optional[str] = None
    output: Optional[str] = None
    result_success: Optional[bool] = None
    run_id: str = ""
    session_id: str = ""
    autonomous_task: bool = False
    task_assessment: dict[str, Any] = Field(default_factory=dict)
    step_number: int = 1
    max_steps: int = 25
    stop_hook_retries: int = 0
    block_code_changes_and_execution: bool = False
    workspace_root: Optional[str] = None


class HookOutcome(BaseModel):
    hook_id: str
    hook_name: str
    event: HookEvent
    matched: bool = False
    decision: HookDecision = "allow"
    action: str = "allow"  # allow | block | feedback | redact | fail_open
    message: str = ""
    modified_output: Optional[str] = None
    duration_ms: int = 0


class HookEvaluationSummary(BaseModel):
    blocked: bool = False
    blocking_hook_id: Optional[str] = None
    blocking_hook_name: Optional[str] = None
    block_reason: str = ""
    feedback: list[str] = Field(default_factory=list)
    modified_output: Optional[str] = None
    outcomes: list[HookOutcome] = Field(default_factory=list)


BUILTIN_HOOKS: tuple[HookDefinition, ...] = (
    HookDefinition(
        id="sensitive_file_and_command_guard",
        name="Sensitive File & Destructive Command Guard",
        description="Blocks reading or writing secret files (.env, *.pem, *.key, SSH keys, credentials.json) and destructive shell commands (rm -rf /, git push --force, git reset --hard, Format-Volume).",
        event="PreToolUse",
        kind="builtin",
        tool_matcher="*",
        enabled=True,
        source="builtin",
        editable=False,
        deletable=False,
    ),
    HookDefinition(
        id="instant_syntax_verifier",
        name="Instant Syntax Verifier",
        description="Immediately verifies .py, .json, and .yaml/.yml syntax in-process after write_workspace_file succeeds and appends line-numbered error feedback for self-correction.",
        event="PostToolUse",
        kind="builtin",
        tool_matcher="write_workspace_file",
        enabled=True,
        source="builtin",
        editable=False,
        deletable=False,
    ),
    HookDefinition(
        id="outbound_secret_scrubber",
        name="Outbound Secret Scrubber",
        description="Scans tool text outputs for high-confidence API keys and private key blocks (sk-..., ghp_..., github_pat_..., AKIA..., PEM keys) and redacts them to [REDACTED_SECRET] before entering LLM messages.",
        event="PostToolUse",
        kind="builtin",
        tool_matcher="*",
        enabled=True,
        source="builtin",
        editable=False,
        deletable=False,
    ),
    HookDefinition(
        id="unverified_plan_gate",
        name="Unverified Plan Gate",
        description="Prevents autonomous runs from completing prematurely while plan steps remain pending (up to MAX_STOP_HOOK_RETRIES = 2, respecting max_steps).",
        event="PreStop",
        kind="builtin",
        tool_matcher="*",
        enabled=True,
        source="builtin",
        editable=False,
        deletable=False,
    ),
)
_BUILTIN_BY_ID: dict[str, HookDefinition] = {hook.id: hook for hook in BUILTIN_HOOKS}


def _slugify_hook_id(raw_name: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "_", raw_name.strip().casefold()).strip("_-")
    if not slug or not slug[0].isalnum():
        slug = f"hook_{uuid.uuid4().hex[:8]}"
    return slug[:64]


def _validate_hook_id(hook_id: str) -> str:
    cleaned = (hook_id or "").strip()
    if not _HOOK_ID_RE.fullmatch(cleaned):
        raise HookValidationError("Hook ID must match ^[a-z0-9][a-z0-9_-]{0,63}$.")
    return cleaned


def _validate_regex(pattern: str | None, label: str) -> None:
    if pattern is None or not pattern.strip():
        return
    try:
        re.compile(pattern)
    except re.error as exc:
        raise HookValidationError(f"Invalid {label} regex: {exc}") from None


def _validate_tool_matcher(matcher: str) -> str:
    cleaned = (matcher or "*").strip()
    if not cleaned:
        return "*"
    if cleaned == "*":
        return "*"
    # Accept pipe-separated literal names or full regex
    if re.fullmatch(r"[A-Za-z0-9_.*|-]+", cleaned):
        return cleaned
    _validate_regex(cleaned, "tool_matcher")
    return cleaned


def _extract_path_from_context(ctx: HookContext) -> Optional[str]:
    if ctx.path and ctx.path.strip():
        return ctx.path.strip()
    args = ctx.arguments if isinstance(ctx.arguments, dict) else {}
    for key in ("path", "file_path", "target_path", "relative_path", "subpath"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _extract_command_strings(arguments: dict[str, Any]) -> list[str]:
    commands: list[str] = []
    for key in ("command", "cmd", "script", "code"):
        val = arguments.get(key)
        if isinstance(val, str) and val.strip():
            commands.append(val)
    return commands


def _is_sensitive_path(raw_path: str) -> bool:
    normalized = raw_path.replace("\\", "/").strip()
    name = PurePosixPath(normalized).name.casefold()
    if not name:
        return False
    if name == ".env.example":
        return False
    if name in _SENSITIVE_FILENAMES or name.startswith(".env."):
        return True
    if name.endswith((".pem", ".key")):
        return True
    # Also scan path components for e.g. ".env" or "id_rsa"
    for part in PurePosixPath(normalized).parts:
        low = part.casefold()
        if low == ".env" or (low.startswith(".env.") and low != ".env.example"):
            return True
    return False


def _matches_tool(matcher: str, tool_name: str, event: HookEvent) -> bool:
    if event == "PreStop":
        return True
    spec = (matcher or "*").strip()
    if not spec or spec == "*":
        return True
    if not tool_name:
        return False
    parts = [part.strip() for part in spec.split("|") if part.strip()]
    if parts and all(re.fullmatch(r"[A-Za-z0-9_.*-]+", part) for part in parts):
        return any(fnmatch.fnmatchcase(tool_name, part) for part in parts)
    try:
        return re.search(spec, tool_name) is not None
    except re.error:
        return False


def _matches_path_glob(path_glob: Optional[str], path_value: Optional[str]) -> bool:
    if not path_glob or not path_glob.strip():
        return True
    if not path_value:
        return False
    normalized = path_value.replace("\\", "/").strip()
    basename = PurePosixPath(normalized).name
    pattern = path_glob.strip().replace("\\", "/")
    return (
        fnmatch.fnmatchcase(normalized.casefold(), pattern.casefold())
        or fnmatch.fnmatchcase(basename.casefold(), pattern.casefold())
    )


def _truncate_hook_text(text: str, limit: int = MAX_HOOK_OUTPUT_CHARS) -> str:
    cleaned = (text or "").strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 3].rstrip() + "..."


def _scrub_secrets(text: str) -> tuple[str, int]:
    scrubbed = text
    hits = 0
    for pattern in _SECRET_REDACTION_PATTERNS:
        scrubbed, count = pattern.subn("[REDACTED_SECRET]", scrubbed)
        hits += count
    return scrubbed, hits


def _verify_syntax_text(file_path: str, content: str) -> Optional[str]:
    suffix = Path(file_path).suffix.casefold()
    try:
        if suffix == ".py":
            ast.parse(content, filename=file_path)
            return None
        if suffix == ".json":
            json.loads(content)
            return None
        if suffix in {".yaml", ".yml"}:
            try:
                import yaml
            except ImportError:
                return None
            yaml.safe_load(content)
            return None
    except SyntaxError as exc:
        line_no = exc.lineno or 1
        return f"Syntax error detected in {file_path} (line {line_no}): {exc.msg}. Fix this before continuing."
    except json.JSONDecodeError as exc:
        return f"Syntax error detected in {file_path} (line {exc.lineno}): {exc.msg}. Fix this before continuing."
    except Exception as exc:
        mark = getattr(exc, "problem_mark", None)
        line_no = (mark.line + 1) if mark is not None and hasattr(mark, "line") else 1
        msg = getattr(exc, "problem", None) or str(exc)
        return f"Syntax error detected in {file_path} (line {line_no}): {msg}. Fix this before continuing."
    return None


def _run_command_hook(hook: HookDefinition, ctx: HookContext, resolved_path: Optional[str]) -> HookOutcome:
    cmd_str = (hook.command or "").strip()
    if not cmd_str:
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="allow",
            action="fail_open",
            message="Command hook has an empty command.",
        )

    payload = json.dumps({
        "event": ctx.event,
        "tool_name": ctx.tool_name,
        "arguments": ctx.arguments,
        "path": resolved_path,
        "result_success": ctx.result_success,
        "output": (ctx.output or "")[:4_000] if ctx.output is not None else None,
        "session_id": ctx.session_id,
        "run_id": ctx.run_id,
    }, ensure_ascii=False)

    try:
        argv = shlex.split(cmd_str, posix=(os.name != "nt"))
        if os.name == "nt":
            cleaned: list[str] = []
            for token in argv:
                if len(token) >= 2 and token[0] == token[-1] and token[0] in {'"', "'"}:
                    inner = token[1:-1]
                    if token[0] == '"':
                        inner = inner.replace('\\"', '"')
                    cleaned.append(inner)
                else:
                    cleaned.append(token)
            argv = cleaned
        if not argv:
            raise ValueError("Empty command argv")
    except ValueError as exc:
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="allow",
            action="fail_open",
            message=f"Could not parse hook command: {exc}",
        )

    try:
        completed = subprocess.run(
            argv,
            input=payload,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=False,
            timeout=float(hook.timeout_seconds),
            check=False,
        )
    except subprocess.TimeoutExpired:
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="allow",
            action="fail_open",
            message=f"Hook command timed out after {hook.timeout_seconds}s (fail-open).",
        )
    except Exception as exc:
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="allow",
            action="fail_open",
            message=f"Hook command failed to run ({type(exc).__name__}); fail-open.",
        )

    stdout = _truncate_hook_text(completed.stdout)
    stderr = _truncate_hook_text(completed.stderr)
    if completed.returncode == 0:
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="allow",
            action="feedback" if stdout else "allow",
            message=stdout,
        )
    if completed.returncode == 2:
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="block",
            action="block",
            message=stderr or stdout or f"Blocked by command hook '{hook.name}'.",
        )
    return HookOutcome(
        hook_id=hook.id,
        hook_name=hook.name,
        event=hook.event,
        matched=True,
        decision="allow",
        action="fail_open",
        message=f"Hook exited with code {completed.returncode} (fail-open)." + (f" {stderr}" if stderr else ""),
    )


class HookEngine:
    """Manages persistent built-in toggles, custom hooks, and deterministic evaluation."""

    def __init__(self, config_path: Path | None = None) -> None:
        self._explicit_config_path = config_path

    def _config_path(self) -> Path:
        return self._explicit_config_path or resolve_hooks_config_path()

    def _load_state(self) -> tuple[set[str], list[HookDefinition]]:
        path = self._config_path()
        if not path.is_file():
            return set(), []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return set(), []
        if not isinstance(raw, dict):
            return set(), []

        disabled_builtins = {
            item for item in (raw.get("disabled_builtins") or [])
            if isinstance(item, str) and item in _BUILTIN_BY_ID
        }
        custom_hooks: list[HookDefinition] = []
        for entry in raw.get("custom_hooks") or []:
            if not isinstance(entry, dict):
                continue
            try:
                hook = HookDefinition.model_validate({
                    **entry,
                    "source": "custom",
                    "editable": True,
                    "deletable": True,
                })
                if hook.id in _BUILTIN_BY_ID or hook.kind == "builtin":
                    continue
                custom_hooks.append(hook)
            except Exception:
                continue
        return disabled_builtins, custom_hooks

    def _save_state(self, disabled_builtins: set[str], custom_hooks: list[HookDefinition]) -> None:
        path = self._config_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "version": 1,
            "disabled_builtins": sorted(disabled_builtins),
            "custom_hooks": [
                hook.model_dump(mode="json", exclude={"source", "editable", "deletable"})
                for hook in sorted(custom_hooks, key=lambda h: (h.event, h.name.casefold(), h.id))
            ],
        }
        serialized = json.dumps(payload, indent=2, ensure_ascii=False)
        fd, tmp_path = tempfile.mkstemp(prefix=".hooks-", suffix=".tmp", dir=str(path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(serialized)
            os.replace(tmp_path, path)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    def list_hooks(self) -> list[HookDefinition]:
        disabled_builtins, custom_hooks = self._load_state()
        builtins = [
            hook.model_copy(update={"enabled": hook.id not in disabled_builtins})
            for hook in BUILTIN_HOOKS
        ]
        custom_sorted = sorted(custom_hooks, key=lambda h: (h.event, h.name.casefold(), h.id))
        event_order = {"PreToolUse": 0, "PostToolUse": 1, "PreStop": 2}
        return sorted(
            [*builtins, *custom_sorted],
            key=lambda h: (0 if h.source == "builtin" else 1, event_order.get(h.event, 9), h.name.casefold(), h.id),
        )

    def get_hook(self, hook_id: str) -> HookDefinition | None:
        for hook in self.list_hooks():
            if hook.id == hook_id:
                return hook
        return None

    def create_hook(
        self,
        *,
        name: str,
        event: HookEvent,
        kind: Literal["pattern_block", "command"],
        description: str = "",
        tool_matcher: str = "*",
        path_glob: Optional[str] = None,
        argument_regex: Optional[str] = None,
        block_message: Optional[str] = None,
        command: Optional[str] = None,
        timeout_seconds: int = DEFAULT_HOOK_TIMEOUT_SECONDS,
        enabled: bool = True,
        hook_id: Optional[str] = None,
    ) -> HookDefinition:
        clean_name = (name or "").strip()
        if not clean_name:
            raise HookValidationError("Hook name is required.")
        if len(clean_name) > 120:
            raise HookValidationError("Hook name must be 120 characters or fewer.")
        if kind == "pattern_block":
            if event != "PreToolUse":
                raise HookValidationError("Pattern block hooks currently support only PreToolUse.")
            if not (path_glob and path_glob.strip()) and not (argument_regex and argument_regex.strip()):
                raise HookValidationError("Pattern block hooks require a path_glob or argument_regex.")
            _validate_regex(argument_regex, "argument_regex")
        elif kind == "command":
            if not command or not command.strip():
                raise HookValidationError("Command hooks require a non-empty command string.")
            if timeout_seconds < MIN_HOOK_TIMEOUT_SECONDS or timeout_seconds > MAX_HOOK_TIMEOUT_SECONDS:
                raise HookValidationError(f"Timeout must be between {MIN_HOOK_TIMEOUT_SECONDS} and {MAX_HOOK_TIMEOUT_SECONDS} seconds.")
        else:
            raise HookValidationError(f"Unsupported custom hook kind: {kind}")

        clean_matcher = _validate_tool_matcher(tool_matcher)
        disabled_builtins, custom_hooks = self._load_state()
        existing_ids = {h.id for h in custom_hooks} | set(_BUILTIN_BY_ID.keys())

        if hook_id is not None:
            resolved_id = _validate_hook_id(hook_id)
            if resolved_id in existing_ids:
                raise HookConflictError(f"Hook ID '{resolved_id}' already exists.")
        else:
            base = _slugify_hook_id(clean_name)
            resolved_id = base
            suffix = 2
            while resolved_id in existing_ids:
                resolved_id = f"{base[:58]}_{suffix}"
                suffix += 1

        record = HookDefinition(
            id=resolved_id,
            name=clean_name,
            description=(description or "").strip()[:300],
            event=event,
            kind=kind,
            tool_matcher=clean_matcher,
            path_glob=path_glob.strip() if isinstance(path_glob, str) and path_glob.strip() else None,
            argument_regex=argument_regex.strip() if isinstance(argument_regex, str) and argument_regex.strip() else None,
            block_message=block_message.strip()[:500] if isinstance(block_message, str) and block_message.strip() else None,
            command=command.strip() if isinstance(command, str) and command.strip() else None,
            timeout_seconds=timeout_seconds,
            enabled=enabled,
            source="custom",
            editable=True,
            deletable=True,
        )
        custom_hooks.append(record)
        self._save_state(disabled_builtins, custom_hooks)
        return record

    def update_hook(self, hook_id: str, **updates: Any) -> HookDefinition:
        _validate_hook_id(hook_id)
        if hook_id in _BUILTIN_BY_ID:
            raise HookForbiddenError("Built-in guardrails cannot be modified; toggle enabled state instead.")
        disabled_builtins, custom_hooks = self._load_state()
        idx = next((i for i, h in enumerate(custom_hooks) if h.id == hook_id), None)
        if idx is None:
            raise HookNotFoundError(f"Hook '{hook_id}' not found.")

        current = custom_hooks[idx]
        merged = current.model_dump()
        for key in (
            "name", "description", "event", "kind", "tool_matcher",
            "path_glob", "argument_regex", "block_message", "command",
            "timeout_seconds", "enabled",
        ):
            if key in updates and updates[key] is not None:
                merged[key] = updates[key]
        if "path_glob" in updates and updates["path_glob"] == "":
            merged["path_glob"] = None
        if "argument_regex" in updates and updates["argument_regex"] == "":
            merged["argument_regex"] = None
        if "block_message" in updates and updates["block_message"] == "":
            merged["block_message"] = None

        merged["name"] = str(merged["name"]).strip()
        if not merged["name"]:
            raise HookValidationError("Hook name is required.")
        merged["tool_matcher"] = _validate_tool_matcher(str(merged.get("tool_matcher") or "*"))
        if merged["kind"] == "pattern_block":
            if merged["event"] != "PreToolUse":
                raise HookValidationError("Pattern block hooks currently support only PreToolUse.")
            if not merged.get("path_glob") and not merged.get("argument_regex"):
                raise HookValidationError("Pattern block hooks require a path_glob or argument_regex.")
            _validate_regex(merged.get("argument_regex"), "argument_regex")
        elif merged["kind"] == "command":
            if not merged.get("command") or not str(merged["command"]).strip():
                raise HookValidationError("Command hooks require a non-empty command string.")
            timeout = int(merged.get("timeout_seconds") or DEFAULT_HOOK_TIMEOUT_SECONDS)
            if timeout < MIN_HOOK_TIMEOUT_SECONDS or timeout > MAX_HOOK_TIMEOUT_SECONDS:
                raise HookValidationError(f"Timeout must be between {MIN_HOOK_TIMEOUT_SECONDS} and {MAX_HOOK_TIMEOUT_SECONDS} seconds.")
            merged["timeout_seconds"] = timeout
        else:
            raise HookValidationError(f"Unsupported custom hook kind: {merged['kind']}")

        updated = HookDefinition.model_validate({**merged, "id": hook_id, "source": "custom", "editable": True, "deletable": True})
        custom_hooks[idx] = updated
        self._save_state(disabled_builtins, custom_hooks)
        return updated

    def set_enabled(self, hook_id: str, enabled: bool) -> HookDefinition:
        _validate_hook_id(hook_id)
        disabled_builtins, custom_hooks = self._load_state()
        if hook_id in _BUILTIN_BY_ID:
            if enabled:
                disabled_builtins.discard(hook_id)
            else:
                disabled_builtins.add(hook_id)
            self._save_state(disabled_builtins, custom_hooks)
            return _BUILTIN_BY_ID[hook_id].model_copy(update={"enabled": enabled})

        idx = next((i for i, h in enumerate(custom_hooks) if h.id == hook_id), None)
        if idx is None:
            raise HookNotFoundError(f"Hook '{hook_id}' not found.")
        updated = custom_hooks[idx].model_copy(update={"enabled": enabled})
        custom_hooks[idx] = updated
        self._save_state(disabled_builtins, custom_hooks)
        return updated

    def delete_hook(self, hook_id: str) -> None:
        _validate_hook_id(hook_id)
        if hook_id in _BUILTIN_BY_ID:
            raise HookForbiddenError("Built-in guardrails cannot be deleted; disable them instead.")
        disabled_builtins, custom_hooks = self._load_state()
        remaining = [h for h in custom_hooks if h.id != hook_id]
        if len(remaining) == len(custom_hooks):
            raise HookNotFoundError(f"Hook '{hook_id}' not found.")
        self._save_state(disabled_builtins, remaining)

    def _evaluate_single(self, hook: HookDefinition, ctx: HookContext) -> HookOutcome:
        started = time.perf_counter()
        resolved_path = _extract_path_from_context(ctx)

        if not _matches_tool(hook.tool_matcher, ctx.tool_name, ctx.event):
            return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)
        if not _matches_path_glob(hook.path_glob, resolved_path):
            return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)

        if hook.kind == "builtin":
            outcome = self._evaluate_builtin(hook, ctx, resolved_path)
        elif hook.kind == "pattern_block":
            outcome = self._evaluate_pattern_block(hook, ctx, resolved_path)
        else:
            if ctx.block_code_changes_and_execution:
                outcome = HookOutcome(
                    hook_id=hook.id,
                    hook_name=hook.name,
                    event=hook.event,
                    matched=False,
                    decision="allow",
                    action="allow",
                    message="Skipped custom command hook because code execution is blocked by constraints.",
                )
            else:
                outcome = _run_command_hook(hook, ctx, resolved_path)

        elapsed_ms = int(round((time.perf_counter() - started) * 1000))
        return outcome.model_copy(update={"duration_ms": elapsed_ms})

    def _evaluate_builtin(self, hook: HookDefinition, ctx: HookContext, resolved_path: Optional[str]) -> HookOutcome:
        if hook.id == "sensitive_file_and_command_guard":
            if resolved_path and _is_sensitive_path(resolved_path):
                return HookOutcome(
                    hook_id=hook.id,
                    hook_name=hook.name,
                    event=hook.event,
                    matched=True,
                    decision="block",
                    action="block",
                    message=f"Access to sensitive file '{resolved_path}' is blocked. Ask the user or use a safe non-secret template (e.g. .env.example).",
                )
            for cmd in _extract_command_strings(ctx.arguments):
                for label, pattern in _DESTRUCTIVE_COMMAND_PATTERNS:
                    if pattern.search(cmd):
                        return HookOutcome(
                            hook_id=hook.id,
                            hook_name=hook.name,
                            event=hook.event,
                            matched=True,
                            decision="block",
                            action="block",
                            message=f"Destructive command pattern '{label}' is blocked for safety. Use a narrower, non-destructive command.",
                        )
            return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=True, decision="allow")

        if hook.id == "instant_syntax_verifier":
            if ctx.result_success is not True or not resolved_path:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)
            suffix = Path(resolved_path).suffix.casefold()
            if suffix not in {".py", ".json", ".yaml", ".yml"}:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)
            content: Optional[str] = None
            raw_arg_content = ctx.arguments.get("content")
            if isinstance(raw_arg_content, str):
                content = raw_arg_content
            else:
                ws_root = Path(ctx.workspace_root or settings.AURA_WORKSPACE_ROOT).resolve()
                candidate = (ws_root / resolved_path).resolve()
                try:
                    candidate.relative_to(ws_root)
                    if candidate.is_file():
                        content = candidate.read_text(encoding="utf-8", errors="replace")
                except (ValueError, OSError):
                    content = None
            if content is None:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=True, decision="allow")
            err = _verify_syntax_text(resolved_path, content)
            if err:
                return HookOutcome(
                    hook_id=hook.id,
                    hook_name=hook.name,
                    event=hook.event,
                    matched=True,
                    decision="allow",
                    action="feedback",
                    message=f"[Hook: instant_syntax_verifier] {err}",
                )
            return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=True, decision="allow")

        if hook.id == "outbound_secret_scrubber":
            raw_out = ctx.output or ""
            if not raw_out:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)
            scrubbed, hit_count = _scrub_secrets(raw_out)
            if hit_count > 0:
                return HookOutcome(
                    hook_id=hook.id,
                    hook_name=hook.name,
                    event=hook.event,
                    matched=True,
                    decision="allow",
                    action="redact",
                    message=f"Redacted {hit_count} potential secret(s) from tool output.",
                    modified_output=scrubbed,
                )
            return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=True, decision="allow")

        if hook.id == "unverified_plan_gate":
            if not ctx.autonomous_task:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)
            if ctx.step_number >= ctx.max_steps or ctx.stop_hook_retries >= MAX_STOP_HOOK_RETRIES:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=True, decision="allow")
            steps = ctx.task_assessment.get("steps") or []
            pending_indices = [
                idx + 1
                for idx, step in enumerate(steps)
                if isinstance(step, dict) and step.get("status") == "pending"
            ]
            if pending_indices:
                nums = ", ".join(str(i) for i in pending_indices[:8])
                return HookOutcome(
                    hook_id=hook.id,
                    hook_name=hook.name,
                    event=hook.event,
                    matched=True,
                    decision="block",
                    action="block",
                    message=(
                        f"Plan step(s) {nums} are still pending. Complete them and call verify_task_step, "
                        "or honestly mark blocked steps before finishing."
                    ),
                )
            return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=True, decision="allow")

        return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)

    def _evaluate_pattern_block(self, hook: HookDefinition, ctx: HookContext, resolved_path: Optional[str]) -> HookOutcome:
        if hook.argument_regex:
            haystack = json.dumps(ctx.arguments, ensure_ascii=False)
            if resolved_path:
                haystack = f"{resolved_path}\n{haystack}"
            if ctx.output:
                haystack = f"{haystack}\n{ctx.output}"
            try:
                if re.search(hook.argument_regex, haystack, re.IGNORECASE) is None:
                    return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False)
            except re.error:
                return HookOutcome(hook_id=hook.id, hook_name=hook.name, event=hook.event, matched=False, action="fail_open")
        reason = hook.block_message or f"Blocked by pattern rule '{hook.name}'."
        return HookOutcome(
            hook_id=hook.id,
            hook_name=hook.name,
            event=hook.event,
            matched=True,
            decision="block",
            action="block",
            message=reason,
        )

    def evaluate(self, event: HookEvent, ctx: HookContext) -> HookEvaluationSummary:
        """Evaluate all enabled hooks matching the given lifecycle event."""
        active_ctx = ctx.model_copy(update={"event": event})
        current_output = active_ctx.output
        feedback: list[str] = []
        outcomes: list[HookOutcome] = []

        for hook in self.list_hooks():
            if not hook.enabled or hook.event != event:
                continue
            step_ctx = active_ctx.model_copy(update={"output": current_output})
            outcome = self._evaluate_single(hook, step_ctx)
            if outcome.matched or outcome.action == "fail_open":
                outcomes.append(outcome)
            if outcome.modified_output is not None:
                current_output = outcome.modified_output
            if outcome.decision == "block":
                return HookEvaluationSummary(
                    blocked=True,
                    blocking_hook_id=hook.id,
                    blocking_hook_name=hook.name,
                    block_reason=outcome.message,
                    feedback=feedback,
                    modified_output=current_output if current_output != ctx.output else None,
                    outcomes=outcomes,
                )
            if outcome.action == "feedback" and outcome.message:
                feedback.append(outcome.message)

        return HookEvaluationSummary(
            blocked=False,
            feedback=feedback,
            modified_output=current_output if current_output != ctx.output else None,
            outcomes=outcomes,
        )

    def dry_run_hook(self, hook_id: str, ctx: HookContext) -> HookOutcome:
        """Evaluate a single hook (even if disabled) against a sample payload for UI testing."""
        hook = self.get_hook(hook_id)
        if hook is None:
            raise HookNotFoundError(f"Hook '{hook_id}' not found.")
        return self._evaluate_single(hook, ctx.model_copy(update={"event": hook.event}))


hook_engine = HookEngine()
