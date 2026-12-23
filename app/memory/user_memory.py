"""Transparent file-backed Global User Memory (MEMORY.md index + per-topic Markdown files)."""

from __future__ import annotations

from datetime import datetime, timezone
import os
from pathlib import Path
import re
import tempfile
from typing import Any, Literal

from pydantic import BaseModel

from app.core.settings import resolve_user_memory_dir
from app.governance.hooks import _SECRET_REDACTION_PATTERNS

try:
    import yaml  # type: ignore[import-untyped]
except ImportError:  # pragma: no cover - fallback parser supported
    yaml = None  # type: ignore[assignment]


UserMemoryType = Literal["user", "feedback", "reference"]

MAX_USER_MEMORY_FILES = 50
MAX_USER_MEMORY_BODY_CHARS = 2_000
MAX_USER_MEMORY_DESCRIPTION_CHARS = 140
MAX_USER_MEMORY_INDEX_LINES = 150
USER_MEMORY_INDEX_FILENAME = "MEMORY.md"

_VALID_MEMORY_TYPES: tuple[UserMemoryType, ...] = ("user", "feedback", "reference")
_MEMORY_TYPE_ORDER: dict[str, int] = {"user": 0, "feedback": 1, "reference": 2}
_MEMORY_TYPE_HEADINGS: dict[UserMemoryType, str] = {
    "user": "User Profile & Preferences",
    "feedback": "Learned Rules & Feedback",
    "reference": "References & Conventions",
}
_MEMORY_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n+|\Z)")


class UserMemoryError(ValueError):
    """Domain error for Global User Memory operations."""

    status_code = 400


class UserMemoryValidationError(UserMemoryError):
    status_code = 400


class UserMemoryLimitError(UserMemoryError):
    status_code = 400


class UserMemoryNotFoundError(UserMemoryError):
    status_code = 404


class UserMemoryRecord(BaseModel):
    """Parsed Global User Memory topic record."""

    name: str
    memory_type: UserMemoryType
    description: str
    content: str
    updated_at: str
    raw_markdown: str = ""


def validate_user_memory_slug(name: Any) -> str:
    """Validate strict lowercase slug identifier and prevent path traversal or index collision."""
    if not isinstance(name, str) or not _MEMORY_SLUG_RE.fullmatch(name):
        raise UserMemoryValidationError(
            "Memory name must be 1–64 lowercase ASCII letters, digits, '_' or '-', starting with a letter or digit."
        )
    if name.casefold() == "memory":
        raise UserMemoryValidationError("Memory name 'memory' is reserved for the MEMORY.md index.")
    return name


def validate_user_memory_type(memory_type: Any) -> UserMemoryType:
    if not isinstance(memory_type, str) or memory_type not in _VALID_MEMORY_TYPES:
        raise UserMemoryValidationError(
            f"Memory type must be one of: {', '.join(_VALID_MEMORY_TYPES)}."
        )
    return memory_type  # type: ignore[return-value]


def _check_no_secrets(text: str, *, field_label: str) -> None:
    for pattern in _SECRET_REDACTION_PATTERNS:
        if pattern.search(text):
            raise UserMemoryValidationError(
                f"Rejected {field_label}: high-confidence secret or credential pattern detected. "
                "Never store API keys, tokens, or private keys in user memory."
            )


def validate_user_memory_description(description: Any) -> str:
    if not isinstance(description, str):
        raise UserMemoryValidationError("Memory description must be a string.")
    cleaned = " ".join(description.strip().splitlines()).strip()
    if not cleaned:
        raise UserMemoryValidationError("Memory description cannot be empty.")
    if len(cleaned) > MAX_USER_MEMORY_DESCRIPTION_CHARS:
        raise UserMemoryValidationError(
            f"Memory description must be at most {MAX_USER_MEMORY_DESCRIPTION_CHARS} characters."
        )
    _check_no_secrets(cleaned, field_label="memory description")
    return cleaned


def validate_user_memory_content(content: Any) -> str:
    if not isinstance(content, str):
        raise UserMemoryValidationError("Memory content must be a string.")
    cleaned = content.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not cleaned:
        raise UserMemoryValidationError("Memory content cannot be empty.")
    if len(cleaned) > MAX_USER_MEMORY_BODY_CHARS:
        raise UserMemoryValidationError(
            f"Memory content must be at most {MAX_USER_MEMORY_BODY_CHARS} characters."
        )
    _check_no_secrets(cleaned, field_label="memory content")
    return cleaned


def _strip_yaml_quotes(value: str) -> str:
    trimmed = value.strip()
    if len(trimmed) >= 2 and trimmed[0] == trimmed[-1] and trimmed[0] in {'"', "'"}:
        inner = trimmed[1:-1]
        if trimmed[0] == '"':
            return inner.replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
        return inner.replace("''", "'")
    return trimmed


def _parse_simple_frontmatter(frontmatter_text: str) -> dict[str, Any]:
    data: dict[str, Any] = {}
    for raw_line in frontmatter_text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if ":" not in raw_line:
            raise UserMemoryValidationError("Invalid line in memory YAML frontmatter.")
        key_part, val_part = raw_line.split(":", 1)
        data[key_part.strip()] = _strip_yaml_quotes(val_part)
    return data


def _load_frontmatter(frontmatter_text: str) -> dict[str, Any]:
    if yaml is not None:
        try:
            loaded = yaml.safe_load(frontmatter_text)
        except yaml.YAMLError as exc:
            raise UserMemoryValidationError(f"Invalid YAML frontmatter in memory file: {exc}") from None
        if not isinstance(loaded, dict):
            raise UserMemoryValidationError("Memory YAML frontmatter must be a mapping.")
        return loaded
    return _parse_simple_frontmatter(frontmatter_text)


def _escape_yaml_scalar(value: str) -> str:
    if yaml is not None:
        return yaml.safe_dump({"v": value}, allow_unicode=True, sort_keys=False).splitlines()[0].split(":", 1)[1].strip()
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")
    return f'"{escaped}"'


def render_user_memory_markdown(
    *,
    name: str,
    memory_type: UserMemoryType,
    description: str,
    content: str,
    updated_at: str,
) -> str:
    """Serialize a validated memory topic into Markdown with YAML frontmatter."""
    if yaml is not None:
        header = yaml.safe_dump(
            {
                "name": name,
                "type": memory_type,
                "description": description,
                "updated_at": updated_at,
            },
            allow_unicode=True,
            sort_keys=False,
        ).strip()
    else:
        header = "\n".join([
            f"name: {_escape_yaml_scalar(name)}",
            f"type: {memory_type}",
            f"description: {_escape_yaml_scalar(description)}",
            f"updated_at: {_escape_yaml_scalar(updated_at)}",
        ])
    return f"---\n{header}\n---\n\n{content.strip()}\n"


def parse_user_memory_markdown(raw: str, *, expected_slug: str | None = None) -> UserMemoryRecord:
    """Parse a per-topic Markdown file with YAML frontmatter."""
    if not isinstance(raw, str):
        raise UserMemoryValidationError("Memory file content must be text.")
    normalized = raw.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if not match:
        raise UserMemoryValidationError("Memory file must begin with YAML frontmatter enclosed in '---' delimiters.")

    meta = _load_frontmatter(match.group(1))
    body = normalized[match.end():].strip()

    raw_name = meta.get("name", expected_slug)
    name = validate_user_memory_slug(raw_name)
    if expected_slug is not None and name != expected_slug:
        name = validate_user_memory_slug(expected_slug)
    memory_type = validate_user_memory_type(meta.get("type"))
    description = validate_user_memory_description(meta.get("description"))
    content = validate_user_memory_content(body)
    raw_updated = meta.get("updated_at")
    updated_at = str(raw_updated).strip() if raw_updated is not None and str(raw_updated).strip() else datetime.now(timezone.utc).isoformat()
    return UserMemoryRecord(
        name=name,
        memory_type=memory_type,
        description=description,
        content=content,
        updated_at=updated_at,
        raw_markdown=normalized,
    )


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mem-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


class UserMemoryStore:
    """File-backed store managing per-topic Markdown files and auto-rebuilt MEMORY.md."""

    def __init__(self, memory_dir: Path | None = None) -> None:
        self._explicit_dir = memory_dir

    def _base_dir(self) -> Path:
        return self._explicit_dir.resolve() if self._explicit_dir is not None else resolve_user_memory_dir()

    def _topic_path(self, name: str) -> Path:
        slug = validate_user_memory_slug(name)
        base = self._base_dir()
        candidate = (base / f"{slug}.md").resolve()
        try:
            candidate.relative_to(base)
        except ValueError as exc:
            raise UserMemoryValidationError("Memory path escapes the user memory directory.") from exc
        return candidate

    def _index_path(self) -> Path:
        return self._base_dir() / USER_MEMORY_INDEX_FILENAME

    def list_memories(self, memory_type: UserMemoryType | None = None) -> list[UserMemoryRecord]:
        base = self._base_dir()
        if not base.is_dir():
            return []
        if memory_type is not None:
            validate_user_memory_type(memory_type)

        records: list[UserMemoryRecord] = []
        for entry in sorted(base.iterdir(), key=lambda p: p.name.casefold()):
            if not entry.is_file() or entry.suffix.casefold() != ".md":
                continue
            if entry.name.casefold() == USER_MEMORY_INDEX_FILENAME.casefold():
                continue
            slug = entry.stem
            if not _MEMORY_SLUG_RE.fullmatch(slug):
                continue
            try:
                raw = entry.read_text(encoding="utf-8")
                record = parse_user_memory_markdown(raw, expected_slug=slug)
            except (OSError, UserMemoryError):
                continue
            if memory_type is None or record.memory_type == memory_type:
                records.append(record)

        records.sort(key=lambda r: (_MEMORY_TYPE_ORDER.get(r.memory_type, 9), r.name))
        return records

    def get_memory(self, name: str) -> UserMemoryRecord | None:
        path = self._topic_path(name)
        if not path.is_file():
            return None
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            return None
        return parse_user_memory_markdown(raw, expected_slug=name)

    def _build_index_text(self, records: list[UserMemoryRecord]) -> str:
        if not records:
            return "# Global User Memory Index\n\n_No user memories saved yet._\n"

        lines: list[str] = ["# Global User Memory Index"]
        grouped: dict[UserMemoryType, list[UserMemoryRecord]] = {
            "user": [],
            "feedback": [],
            "reference": [],
        }
        for record in records:
            grouped[record.memory_type].append(record)

        omitted = 0
        for mtype in _VALID_MEMORY_TYPES:
            items = sorted(grouped[mtype], key=lambda r: r.name)
            if not items:
                continue
            section_lines = ["", f"## {_MEMORY_TYPE_HEADINGS[mtype]}"]
            if len(lines) + len(section_lines) >= MAX_USER_MEMORY_INDEX_LINES:
                omitted += len(items)
                continue
            lines.extend(section_lines)
            for item in items:
                if len(lines) >= MAX_USER_MEMORY_INDEX_LINES - 1:
                    omitted += 1
                    continue
                summary = " ".join(item.description.splitlines()).strip()
                lines.append(f"- `{item.name}` ({item.memory_type}): {summary}")

        if omitted > 0:
            lines.append(f"- ... ({omitted} additional memories omitted due to index line cap)")
        return "\n".join(lines[:MAX_USER_MEMORY_INDEX_LINES]) + "\n"

    def render_index(self) -> str:
        """Deterministically rebuild and return the MEMORY.md index."""
        records = self.list_memories()
        text = self._build_index_text(records)
        base = self._base_dir()
        if records or self._index_path().is_file():
            _atomic_write_text(self._index_path(), text)
        elif base.is_dir():
            _atomic_write_text(self._index_path(), text)
        return text

    def upsert_memory(
        self,
        name: str,
        memory_type: UserMemoryType,
        description: str,
        content: str,
    ) -> tuple[UserMemoryRecord, Literal["created", "updated"]]:
        slug = validate_user_memory_slug(name)
        valid_type = validate_user_memory_type(memory_type)
        valid_desc = validate_user_memory_description(description)
        valid_content = validate_user_memory_content(content)

        path = self._topic_path(slug)
        existed = path.is_file()
        if not existed:
            existing_records = self.list_memories()
            if len(existing_records) >= MAX_USER_MEMORY_FILES:
                raise UserMemoryLimitError(
                    f"Maximum of {MAX_USER_MEMORY_FILES} user memory files reached. "
                    "Update or delete an existing memory before creating a new one."
                )

        updated_at = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
        raw_md = render_user_memory_markdown(
            name=slug,
            memory_type=valid_type,
            description=valid_desc,
            content=valid_content,
            updated_at=updated_at,
        )
        _atomic_write_text(path, raw_md)
        record = UserMemoryRecord(
            name=slug,
            memory_type=valid_type,
            description=valid_desc,
            content=valid_content,
            updated_at=updated_at,
            raw_markdown=raw_md,
        )
        self.render_index()
        return record, ("updated" if existed else "created")

    def delete_memory(self, name: str) -> bool:
        path = self._topic_path(name)
        if not path.is_file():
            return False
        path.unlink()
        self.render_index()
        return True


user_memory_store = UserMemoryStore()
