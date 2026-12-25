"""Transparent file-backed per-project memory (PROJECT_MEMORY.md index + per-topic Markdown files)."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
from pathlib import Path
import re
from typing import Any, Literal

from pydantic import BaseModel

from app.core.settings import resolve_project_memory_root
from app.memory.user_memory import (
    _FRONTMATTER_RE,
    _MEMORY_SLUG_RE,
    _atomic_write_text,
    _check_no_secrets,
    _escape_yaml_scalar,
    _load_frontmatter,
    yaml,
)


ProjectMemoryType = Literal["architecture", "decision", "convention", "status"]

MAX_PROJECT_MEMORY_FILES = 50
MAX_PROJECT_MEMORY_BODY_CHARS = 2_000
MAX_PROJECT_MEMORY_DESCRIPTION_CHARS = 140
MAX_PROJECT_MEMORY_INDEX_LINES = 150
PROJECT_MEMORY_INDEX_FILENAME = "PROJECT_MEMORY.md"
PROJECT_INSTRUCTION_FILENAMES: tuple[str, ...] = ("KURACTUS.md", "AGENTS.md")

_VALID_PROJECT_MEMORY_TYPES: tuple[ProjectMemoryType, ...] = (
    "architecture",
    "decision",
    "convention",
    "status",
)
_PROJECT_MEMORY_TYPE_ORDER: dict[str, int] = {
    "architecture": 0,
    "decision": 1,
    "convention": 2,
    "status": 3,
}
_PROJECT_MEMORY_TYPE_HEADINGS: dict[ProjectMemoryType, str] = {
    "architecture": "Architecture & Topology",
    "decision": "Decisions (ADRs)",
    "convention": "Conventions & Commands",
    "status": "Active Status & Next Steps",
}
_NON_SLUG_RE = re.compile(r"[^a-z0-9]+")


class ProjectMemoryError(ValueError):
    """Domain error for Project Memory operations."""

    status_code = 400


class ProjectMemoryValidationError(ProjectMemoryError):
    status_code = 400


class ProjectMemoryLimitError(ProjectMemoryError):
    status_code = 400


class ProjectMemoryNotFoundError(ProjectMemoryError):
    status_code = 404


class ProjectMemoryRecord(BaseModel):
    """Parsed Project Memory topic record."""

    name: str
    memory_type: ProjectMemoryType
    description: str
    content: str
    updated_at: str
    raw_markdown: str = ""


def validate_project_name(project_name: Any) -> str:
    """Validate a non-empty project name identifier."""
    if not isinstance(project_name, str):
        raise ProjectMemoryValidationError("Project name must be a non-empty string.")
    cleaned = project_name.strip()
    if not cleaned or "\x00" in cleaned:
        raise ProjectMemoryValidationError("Project name cannot be empty or contain NUL bytes.")
    if len(cleaned) > 128:
        raise ProjectMemoryValidationError("Project name must be at most 128 characters.")
    return cleaned


def derive_project_memory_key(project_name: Any) -> str:
    """Derive a deterministic, collision-resistant, path-safe directory key for a project."""
    cleaned = validate_project_name(project_name)
    slug = _NON_SLUG_RE.sub("-", cleaned.lower()).strip("-")[:48] or "project"
    digest = hashlib.sha256(cleaned.encode("utf-8")).hexdigest()[:12]
    return f"{slug}-{digest}"


def validate_project_memory_slug(name: Any) -> str:
    """Validate strict lowercase slug identifier and prevent path traversal or index collision."""
    if not isinstance(name, str) or not _MEMORY_SLUG_RE.fullmatch(name):
        raise ProjectMemoryValidationError(
            "Memory name must be 1–64 lowercase ASCII letters, digits, '_' or '-', starting with a letter or digit."
        )
    if name.casefold() in {"project_memory", "project-memory"}:
        raise ProjectMemoryValidationError(
            f"Memory name '{name}' is reserved for the {PROJECT_MEMORY_INDEX_FILENAME} index."
        )
    return name


def validate_project_memory_type(memory_type: Any) -> ProjectMemoryType:
    if not isinstance(memory_type, str) or memory_type not in _VALID_PROJECT_MEMORY_TYPES:
        raise ProjectMemoryValidationError(
            f"Project memory type must be one of: {', '.join(_VALID_PROJECT_MEMORY_TYPES)}."
        )
    return memory_type  # type: ignore[return-value]


def validate_project_memory_description(description: Any) -> str:
    if not isinstance(description, str):
        raise ProjectMemoryValidationError("Memory description must be a string.")
    cleaned = " ".join(description.strip().splitlines()).strip()
    if not cleaned:
        raise ProjectMemoryValidationError("Memory description cannot be empty.")
    if len(cleaned) > MAX_PROJECT_MEMORY_DESCRIPTION_CHARS:
        raise ProjectMemoryValidationError(
            f"Memory description must be at most {MAX_PROJECT_MEMORY_DESCRIPTION_CHARS} characters."
        )
    try:
        _check_no_secrets(cleaned, field_label="project memory description")
    except ValueError as exc:
        raise ProjectMemoryValidationError(str(exc)) from None
    return cleaned


def validate_project_memory_content(content: Any) -> str:
    if not isinstance(content, str):
        raise ProjectMemoryValidationError("Memory content must be a string.")
    cleaned = content.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not cleaned:
        raise ProjectMemoryValidationError("Memory content cannot be empty.")
    if len(cleaned) > MAX_PROJECT_MEMORY_BODY_CHARS:
        raise ProjectMemoryValidationError(
            f"Memory content must be at most {MAX_PROJECT_MEMORY_BODY_CHARS} characters."
        )
    try:
        _check_no_secrets(cleaned, field_label="project memory content")
    except ValueError as exc:
        raise ProjectMemoryValidationError(str(exc)) from None
    return cleaned


def render_project_memory_markdown(
    *,
    name: str,
    memory_type: ProjectMemoryType,
    description: str,
    content: str,
    updated_at: str,
) -> str:
    """Serialize a validated project memory topic into Markdown with YAML frontmatter."""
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


def parse_project_memory_markdown(raw: str, *, expected_slug: str | None = None) -> ProjectMemoryRecord:
    """Parse a per-topic Project Memory Markdown file with YAML frontmatter."""
    if not isinstance(raw, str):
        raise ProjectMemoryValidationError("Memory file content must be text.")
    normalized = raw.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if not match:
        raise ProjectMemoryValidationError(
            "Memory file must begin with YAML frontmatter enclosed in '---' delimiters."
        )

    try:
        meta = _load_frontmatter(match.group(1))
    except ValueError as exc:
        raise ProjectMemoryValidationError(str(exc)) from None
    body = normalized[match.end():].strip()

    raw_name = meta.get("name", expected_slug)
    name = validate_project_memory_slug(raw_name)
    if expected_slug is not None and name != expected_slug:
        name = validate_project_memory_slug(expected_slug)
    memory_type = validate_project_memory_type(meta.get("type"))
    description = validate_project_memory_description(meta.get("description"))
    content = validate_project_memory_content(body)
    raw_updated = meta.get("updated_at")
    updated_at = (
        str(raw_updated).strip()
        if raw_updated is not None and str(raw_updated).strip()
        else datetime.now(timezone.utc).isoformat()
    )
    return ProjectMemoryRecord(
        name=name,
        memory_type=memory_type,
        description=description,
        content=content,
        updated_at=updated_at,
        raw_markdown=normalized,
    )


def load_project_instruction_file(
    project_root: Path | None,
    max_chars: int = 8_000,
) -> tuple[str | None, str | None]:
    """Read KURACTUS.md (preferred) or AGENTS.md (fallback) read-only from a project root."""
    if project_root is None or max_chars <= 0:
        return None, None
    try:
        root = Path(project_root).expanduser().resolve()
    except (OSError, ValueError):
        return None, None
    if not root.is_dir():
        return None, None

    for filename in PROJECT_INSTRUCTION_FILENAMES:
        candidate = root / filename
        try:
            resolved = candidate.resolve()
            resolved.relative_to(root)
        except (OSError, ValueError):
            continue
        if not resolved.is_file():
            continue
        try:
            text = resolved.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        normalized = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").strip()
        if not normalized:
            continue
        if len(normalized) > max_chars:
            suffix = f"\n\n... [truncated to {max_chars} chars]"
            keep = max(0, max_chars - len(suffix))
            normalized = normalized[:keep].rstrip() + suffix
        return filename, normalized
    return None, None


class ProjectMemoryStore:
    """File-backed store managing isolated per-project Markdown topics and PROJECT_MEMORY.md."""

    def __init__(self, root_dir: Path | None = None) -> None:
        self._explicit_root = root_dir

    def _root_dir(self) -> Path:
        return (
            self._explicit_root.expanduser().resolve()
            if self._explicit_root is not None
            else resolve_project_memory_root()
        )

    def _project_dir(self, project_name: str) -> Path:
        root = self._root_dir()
        key = derive_project_memory_key(project_name)
        candidate = (root / key).resolve()
        try:
            candidate.relative_to(root)
        except ValueError as exc:
            raise ProjectMemoryValidationError("Project memory path escapes the project memory root.") from exc
        return candidate

    def _topic_path(self, project_name: str, name: str) -> Path:
        slug = validate_project_memory_slug(name)
        project_dir = self._project_dir(project_name)
        candidate = (project_dir / f"{slug}.md").resolve()
        try:
            candidate.relative_to(project_dir)
        except ValueError as exc:
            raise ProjectMemoryValidationError("Memory path escapes the project memory directory.") from exc
        return candidate

    def _index_path(self, project_name: str) -> Path:
        return self._project_dir(project_name) / PROJECT_MEMORY_INDEX_FILENAME

    def list_memories(
        self,
        project_name: str,
        memory_type: ProjectMemoryType | None = None,
    ) -> list[ProjectMemoryRecord]:
        project_dir = self._project_dir(project_name)
        if not project_dir.is_dir():
            return []
        if memory_type is not None:
            validate_project_memory_type(memory_type)

        records: list[ProjectMemoryRecord] = []
        for entry in sorted(project_dir.iterdir(), key=lambda p: p.name.casefold()):
            if not entry.is_file() or entry.suffix.casefold() != ".md":
                continue
            if entry.name.casefold() == PROJECT_MEMORY_INDEX_FILENAME.casefold():
                continue
            slug = entry.stem
            if not _MEMORY_SLUG_RE.fullmatch(slug):
                continue
            try:
                raw = entry.read_text(encoding="utf-8")
                record = parse_project_memory_markdown(raw, expected_slug=slug)
            except (OSError, ProjectMemoryError):
                continue
            if memory_type is None or record.memory_type == memory_type:
                records.append(record)

        records.sort(key=lambda r: (_PROJECT_MEMORY_TYPE_ORDER.get(r.memory_type, 9), r.name))
        return records

    def get_memory(self, project_name: str, name: str) -> ProjectMemoryRecord | None:
        path = self._topic_path(project_name, name)
        if not path.is_file():
            return None
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            return None
        return parse_project_memory_markdown(raw, expected_slug=name)

    def _build_index_text(self, project_name: str, records: list[ProjectMemoryRecord]) -> str:
        safe_title = " ".join(validate_project_name(project_name).splitlines()).strip()
        heading = f"# Project Memory Index: {safe_title}"
        if not records:
            return f"{heading}\n\n_No project memories saved yet._\n"

        lines: list[str] = [heading]
        grouped: dict[ProjectMemoryType, list[ProjectMemoryRecord]] = {
            "architecture": [],
            "decision": [],
            "convention": [],
            "status": [],
        }
        for record in records:
            grouped[record.memory_type].append(record)

        omitted = 0
        for mtype in _VALID_PROJECT_MEMORY_TYPES:
            items = sorted(grouped[mtype], key=lambda r: r.name)
            if not items:
                continue
            section_lines = ["", f"## {_PROJECT_MEMORY_TYPE_HEADINGS[mtype]}"]
            if len(lines) + len(section_lines) >= MAX_PROJECT_MEMORY_INDEX_LINES:
                omitted += len(items)
                continue
            lines.extend(section_lines)
            for item in items:
                if len(lines) >= MAX_PROJECT_MEMORY_INDEX_LINES - 1:
                    omitted += 1
                    continue
                summary = " ".join(item.description.splitlines()).strip()
                lines.append(f"- `{item.name}` ({item.memory_type}): {summary}")

        if omitted > 0:
            lines.append(f"- ... ({omitted} additional memories omitted due to index line cap)")
        return "\n".join(lines[:MAX_PROJECT_MEMORY_INDEX_LINES]) + "\n"

    def render_index(self, project_name: str) -> str:
        """Deterministically rebuild and return PROJECT_MEMORY.md for the given project."""
        records = self.list_memories(project_name)
        text = self._build_index_text(project_name, records)
        project_dir = self._project_dir(project_name)
        index_path = self._index_path(project_name)
        if records or index_path.is_file() or project_dir.is_dir():
            _atomic_write_text(index_path, text)
        return text

    def upsert_memory(
        self,
        project_name: str,
        name: str,
        memory_type: ProjectMemoryType,
        description: str,
        content: str,
    ) -> tuple[ProjectMemoryRecord, Literal["created", "updated"]]:
        slug = validate_project_memory_slug(name)
        valid_type = validate_project_memory_type(memory_type)
        valid_desc = validate_project_memory_description(description)
        valid_content = validate_project_memory_content(content)

        path = self._topic_path(project_name, slug)
        existed = path.is_file()
        if not existed:
            existing_records = self.list_memories(project_name)
            if len(existing_records) >= MAX_PROJECT_MEMORY_FILES:
                raise ProjectMemoryLimitError(
                    f"Maximum of {MAX_PROJECT_MEMORY_FILES} project memory files reached for this project. "
                    "Update or delete an existing memory before creating a new one."
                )

        updated_at = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
        raw_md = render_project_memory_markdown(
            name=slug,
            memory_type=valid_type,
            description=valid_desc,
            content=valid_content,
            updated_at=updated_at,
        )
        _atomic_write_text(path, raw_md)
        record = ProjectMemoryRecord(
            name=slug,
            memory_type=valid_type,
            description=valid_desc,
            content=valid_content,
            updated_at=updated_at,
            raw_markdown=raw_md,
        )
        self.render_index(project_name)
        return record, ("updated" if existed else "created")

    def delete_memory(self, project_name: str, name: str) -> bool:
        path = self._topic_path(project_name, name)
        if not path.is_file():
            return False
        path.unlink()
        self.render_index(project_name)
        return True


project_memory_store = ProjectMemoryStore()
