"""Standards-compliant SKILL.md parser, validator, and 2-tier global SkillRegistry."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import tempfile
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.core.logging import logger
from app.core.settings import resolve_user_skills_dir
from app.tools.registry import ToolRegistry, tool_registry

try:
    import yaml  # type: ignore[import-untyped]
except ImportError:  # pragma: no cover - fallback parser covered independently
    yaml = None  # type: ignore[assignment]


SKILL_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
SKILL_DESCRIPTION_MAX_CHARS = 400
SKILL_BODY_MAX_CHARS = 32_000
SKILL_MAX_CAPABILITIES = 32
SKILL_STATE_FILENAME = ".skill_state.json"
BUILTIN_SKILLS_DIR = Path(__file__).resolve().parent / "skills"

_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n+|\Z)")


class SkillError(ValueError):
    """Domain error for Agent Skill validation, permissions, or storage operations."""

    status_code = 400


class SkillValidationError(SkillError):
    status_code = 400


class SkillPermissionError(SkillError):
    status_code = 403


class SkillNotFoundError(SkillError):
    status_code = 404


class SkillConflictError(SkillError):
    status_code = 409


class ParsedSkill(BaseModel):
    """Parsed standards-compliant SKILL.md document."""

    name: str
    description: str
    capabilities: list[str] = Field(default_factory=list)
    body: str
    enabled: bool = True


class SkillRecord(ParsedSkill):
    """Resolved skill entry returned by SkillRegistry and REST API."""

    source: Literal["builtin", "custom"]
    editable: bool
    deletable: bool
    raw_markdown: str
    updated_at: datetime | None = None


def validate_skill_slug(name: Any) -> str:
    """Validate strict lowercase slug identifier to prevent path traversal."""
    if not isinstance(name, str) or not SKILL_SLUG_RE.fullmatch(name):
        raise SkillValidationError(
            "Skill name must be 1–64 lowercase ASCII letters, digits, '_' or '-', starting with a letter or digit."
        )
    return name


def validate_skill_description(description: Any) -> str:
    if not isinstance(description, str):
        raise SkillValidationError("Skill description must be a string.")
    cleaned = " ".join(description.strip().splitlines()).strip()
    if not cleaned:
        raise SkillValidationError("Skill description cannot be empty.")
    if len(cleaned) > SKILL_DESCRIPTION_MAX_CHARS:
        raise SkillValidationError(
            f"Skill description must be at most {SKILL_DESCRIPTION_MAX_CHARS} characters."
        )
    return cleaned


def validate_skill_body(body: Any) -> str:
    if not isinstance(body, str):
        raise SkillValidationError("Skill Markdown instructions must be a string.")
    cleaned = body.strip()
    if not cleaned:
        raise SkillValidationError("Skill Markdown instructions cannot be empty.")
    if len(cleaned) > SKILL_BODY_MAX_CHARS:
        raise SkillValidationError(
            f"Skill Markdown instructions must be at most {SKILL_BODY_MAX_CHARS} characters."
        )
    return cleaned


def available_capabilities(registry: ToolRegistry | None = None) -> list[dict[str, Any]]:
    """Return sorted abstract capabilities currently backed by ToolRegistry and enabled MCP providers."""
    active_registry = registry or tool_registry
    cap_providers = active_registry.capability_providers
    by_capability: dict[str, dict[str, Any]] = {}

    for metadata in cap_providers.list_providers():
        if not metadata.enabled:
            continue
        bindings = cap_providers.get_capability_tools(metadata.provider_id)
        for capability, tools in sorted(bindings.items()):
            entry = by_capability.get(capability)
            if entry is None:
                by_capability[capability] = {
                    "capability": capability,
                    "provider_id": metadata.provider_id,
                    "provider_name": metadata.name,
                    "tools": sorted(dict.fromkeys(tools)),
                    "privacy_boundary": metadata.privacy_boundary.value,
                }
            else:
                merged_tools = sorted(dict.fromkeys([*entry["tools"], *tools]))
                entry["tools"] = merged_tools

    return [by_capability[cap] for cap in sorted(by_capability)]


def valid_capability_ids(registry: ToolRegistry | None = None) -> set[str]:
    return {item["capability"] for item in available_capabilities(registry)}


def _tool_name_to_capabilities_map(registry: ToolRegistry) -> dict[str, list[str]]:
    mapping: dict[str, list[str]] = {}
    for item in available_capabilities(registry):
        cap = item["capability"]
        for tool_name in item["tools"]:
            mapping.setdefault(tool_name, []).append(cap)
    return mapping


def validate_capabilities(
    raw_capabilities: Any,
    *,
    registry: ToolRegistry | None = None,
    allow_unknown: bool = False,
    from_allowed_tools: bool = False,
) -> list[str]:
    """Validate and deduplicate requested capability IDs against ToolRegistry."""
    if raw_capabilities is None:
        items: list[Any] = []
    elif isinstance(raw_capabilities, str):
        items = [part for part in re.split(r"[\s,]+", raw_capabilities.strip()) if part]
    elif isinstance(raw_capabilities, list):
        items = raw_capabilities
    else:
        raise SkillValidationError("Skill capabilities must be a list of strings.")

    normalized: list[str] = []
    seen: set[str] = set()
    active_registry = registry or tool_registry
    tool_map = _tool_name_to_capabilities_map(active_registry) if from_allowed_tools else {}
    known = valid_capability_ids(active_registry) if not allow_unknown else set()

    for raw in items:
        if not isinstance(raw, str):
            raise SkillValidationError("Each skill capability must be a string.")
        token = raw.strip()
        if not token:
            continue
        if from_allowed_tools and not allow_unknown and token not in known and token in tool_map:
            mapped_caps = tool_map[token]
        else:
            mapped_caps = [token]
        for cap in mapped_caps:
            if not allow_unknown and cap not in known:
                raise SkillValidationError(f"Unknown or unavailable capability: '{cap}'.")
            if cap not in seen:
                seen.add(cap)
                normalized.append(cap)
                if len(normalized) > SKILL_MAX_CAPABILITIES:
                    raise SkillValidationError(
                        f"A skill can declare at most {SKILL_MAX_CAPABILITIES} capabilities."
                    )
    return normalized


def _strip_yaml_quotes(value: str) -> str:
    trimmed = value.strip()
    if len(trimmed) >= 2 and trimmed[0] == trimmed[-1] and trimmed[0] in {'"', "'"}:
        inner = trimmed[1:-1]
        if trimmed[0] == '"':
            return inner.replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
        return inner.replace("''", "'")
    return trimmed


def _parse_simple_yaml_frontmatter(frontmatter_text: str) -> dict[str, Any]:
    """Zero-dependency fallback parser for simple SKILL.md YAML frontmatter."""
    data: dict[str, Any] = {}
    lines = frontmatter_text.splitlines()
    idx = 0
    while idx < len(lines):
        raw_line = lines[idx]
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            idx += 1
            continue
        if raw_line.startswith((" ", "\t")):
            raise SkillValidationError("Invalid indentation in SKILL.md YAML frontmatter.")
        if ":" not in raw_line:
            raise SkillValidationError("Invalid line in SKILL.md YAML frontmatter.")
        key_part, val_part = raw_line.split(":", 1)
        key = key_part.strip()
        val_raw = val_part.strip()
        idx += 1

        if not val_raw:
            items: list[str] = []
            while idx < len(lines):
                next_line = lines[idx]
                next_stripped = next_line.strip()
                if not next_stripped or next_stripped.startswith("#"):
                    idx += 1
                    continue
                if next_stripped.startswith("- "):
                    items.append(_strip_yaml_quotes(next_stripped[2:]))
                    idx += 1
                    continue
                if next_line.startswith((" ", "\t")):
                    idx += 1
                    continue
                break
            data[key] = items
            continue

        if val_raw.startswith("[") and val_raw.endswith("]"):
            inner = val_raw[1:-1].strip()
            data[key] = [_strip_yaml_quotes(part) for part in inner.split(",") if part.strip()] if inner else []
        elif val_raw.lower() in {"true", "false"}:
            data[key] = val_raw.lower() == "true"
        else:
            data[key] = _strip_yaml_quotes(val_raw)
    return data


def _load_frontmatter_mapping(frontmatter_text: str) -> dict[str, Any]:
    if yaml is not None:
        try:
            loaded = yaml.safe_load(frontmatter_text)
        except yaml.YAMLError as exc:
            raise SkillValidationError(f"Invalid YAML frontmatter in SKILL.md: {exc}") from None
        if not isinstance(loaded, dict):
            raise SkillValidationError("SKILL.md YAML frontmatter must be a key-value mapping.")
        return loaded
    return _parse_simple_yaml_frontmatter(frontmatter_text)


def _extract_capabilities_field(
    meta: dict[str, Any],
    *,
    registry: ToolRegistry | None = None,
    allow_unknown: bool = False,
) -> list[str]:
    if "capabilities" in meta:
        return validate_capabilities(meta.get("capabilities"), registry=registry, allow_unknown=allow_unknown)
    if "allowed-tools" in meta:
        return validate_capabilities(
            meta.get("allowed-tools"),
            registry=registry,
            allow_unknown=allow_unknown,
            from_allowed_tools=True,
        )
    if "allowed_tools" in meta:
        return validate_capabilities(
            meta.get("allowed_tools"),
            registry=registry,
            allow_unknown=allow_unknown,
            from_allowed_tools=True,
        )
    return []


def parse_skill_markdown(
    raw: str,
    *,
    registry: ToolRegistry | None = None,
    allow_unknown_capabilities: bool = False,
) -> ParsedSkill:
    """Parse standards-compliant SKILL.md (YAML frontmatter + Markdown body)."""
    if not isinstance(raw, str):
        raise SkillValidationError("SKILL.md content must be text.")
    normalized = raw.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    match = _FRONTMATTER_RE.match(normalized)
    if not match:
        raise SkillValidationError("SKILL.md must begin with YAML frontmatter enclosed in '---' delimiters.")

    frontmatter_raw = match.group(1)
    body_raw = normalized[match.end():]
    meta = _load_frontmatter_mapping(frontmatter_raw)

    name = validate_skill_slug(meta.get("name"))
    description = validate_skill_description(meta.get("description"))
    raw_enabled = meta.get("enabled", True)
    if not isinstance(raw_enabled, bool):
        raise SkillValidationError("Skill 'enabled' frontmatter field must be a boolean.")
    capabilities = _extract_capabilities_field(
        meta,
        registry=registry,
        allow_unknown=allow_unknown_capabilities,
    )
    body = validate_skill_body(body_raw)
    return ParsedSkill(
        name=name,
        description=description,
        capabilities=capabilities,
        body=body,
        enabled=raw_enabled,
    )


def render_skill_markdown(skill: ParsedSkill) -> str:
    """Serialize a skill deterministically into canonical SKILL.md format."""
    meta = {
        "name": validate_skill_slug(skill.name),
        "description": validate_skill_description(skill.description),
        "capabilities": list(dict.fromkeys(skill.capabilities)),
        "enabled": bool(skill.enabled),
    }
    body = validate_skill_body(skill.body)
    if yaml is not None:
        frontmatter = yaml.safe_dump(
            meta,
            sort_keys=False,
            allow_unicode=True,
            default_flow_style=False,
        ).strip()
    else:
        lines = [
            f"name: {meta['name']}",
            f"description: {json.dumps(meta['description'], ensure_ascii=False)}",
        ]
        if meta["capabilities"]:
            lines.append("capabilities:")
            lines.extend(f"  - {cap}" for cap in meta["capabilities"])
        else:
            lines.append("capabilities: []")
        lines.append(f"enabled: {'true' if meta['enabled'] else 'false'}")
        frontmatter = "\n".join(lines)
    return f"---\n{frontmatter}\n---\n\n{body}\n"


def _ensure_regular_dir(path: Path) -> Path:
    if path.is_symlink() or path.is_junction():
        raise SkillPermissionError("Skill storage directory cannot be a symlink or junction.")
    return path


def _safe_skill_file(base_dir: Path, slug: str) -> Path:
    validated = validate_skill_slug(slug)
    _ensure_regular_dir(base_dir)
    base_resolved = base_dir.resolve()
    skill_dir = base_dir / validated
    if skill_dir.exists() and (skill_dir.is_symlink() or skill_dir.is_junction()):
        raise SkillPermissionError("Skill folder cannot be a symlink or junction.")
    skill_file = skill_dir / "SKILL.md"
    if skill_file.exists() and (skill_file.is_symlink() or skill_file.is_junction()):
        raise SkillPermissionError("SKILL.md cannot be a symlink or junction.")
    if not skill_file.resolve().is_relative_to(base_resolved):
        raise SkillPermissionError("Skill path escapes the configured skills directory.")
    return skill_file


def _write_text_atomic(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temp_path = tempfile.mkstemp(prefix=".skill-", dir=target.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
        os.replace(temp_path, target)
    finally:
        Path(temp_path).unlink(missing_ok=True)


class SkillRegistry:
    """2-tier disk-backed global Agent Skills registry (read-only built-ins + editable custom skills)."""

    def __init__(
        self,
        *,
        builtin_dir: Path | None = None,
        user_dir: Path | None = None,
        registry: ToolRegistry | None = None,
    ) -> None:
        self._builtin_dir = builtin_dir
        self._user_dir = user_dir
        self._tool_registry = registry

    @property
    def builtin_dir(self) -> Path:
        return self._builtin_dir if self._builtin_dir is not None else BUILTIN_SKILLS_DIR

    @property
    def user_dir(self) -> Path:
        return self._user_dir if self._user_dir is not None else resolve_user_skills_dir()

    def _active_tool_registry(self) -> ToolRegistry:
        return self._tool_registry if self._tool_registry is not None else tool_registry

    def _state_file(self) -> Path:
        base = self.user_dir
        _ensure_regular_dir(base)
        return base / SKILL_STATE_FILENAME

    def _read_disabled_builtins(self) -> set[str]:
        state_file = self._state_file()
        if not state_file.is_file():
            return set()
        if state_file.is_symlink() or state_file.is_junction():
            logger.warning("Ignoring non-regular skill state file at '%s'.", state_file)
            return set()
        try:
            payload = json.loads(state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            logger.warning("Could not parse skill state overrides at '%s'; defaulting to all enabled.", state_file)
            return set()
        raw_disabled = payload.get("disabled_builtins") if isinstance(payload, dict) else None
        if not isinstance(raw_disabled, list):
            return set()
        return {item for item in raw_disabled if isinstance(item, str) and SKILL_SLUG_RE.fullmatch(item)}

    def _write_disabled_builtins(self, disabled: set[str]) -> None:
        state_file = self._state_file()
        payload = {"disabled_builtins": sorted(disabled)}
        _write_text_atomic(state_file, json.dumps(payload, indent=2) + "\n")

    def _load_dir(
        self,
        directory: Path,
        *,
        source: Literal["builtin", "custom"],
        disabled_builtins: set[str] | None = None,
    ) -> dict[str, SkillRecord]:
        if not directory.is_dir():
            return {}
        _ensure_regular_dir(directory)
        records: dict[str, SkillRecord] = {}
        for child in sorted(directory.iterdir(), key=lambda p: p.name):
            if not child.is_dir() or child.name.startswith("."):
                continue
            if not SKILL_SLUG_RE.fullmatch(child.name):
                continue
            if child.is_symlink() or child.is_junction():
                continue
            skill_file = child / "SKILL.md"
            if not skill_file.is_file() or skill_file.is_symlink() or skill_file.is_junction():
                continue
            try:
                raw_text = skill_file.read_text(encoding="utf-8")
                parsed = parse_skill_markdown(
                    raw_text,
                    registry=self._active_tool_registry(),
                    allow_unknown_capabilities=(source == "builtin"),
                )
                if parsed.name != child.name:
                    logger.warning(
                        "Skipping SKILL.md in '%s': frontmatter name '%s' mismatches directory '%s'.",
                        skill_file,
                        parsed.name,
                        child.name,
                    )
                    continue
                stat = skill_file.stat()
                updated_at = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc)
            except (OSError, SkillError) as exc:
                logger.warning("Skipping invalid %s skill '%s': %s", source, child.name, exc)
                continue

            is_builtin = source == "builtin"
            enabled = parsed.enabled and (parsed.name not in (disabled_builtins or set())) if is_builtin else parsed.enabled
            effective_parsed = parsed.model_copy(update={"enabled": enabled})
            records[parsed.name] = SkillRecord(
                name=parsed.name,
                description=parsed.description,
                capabilities=parsed.capabilities,
                body=parsed.body,
                enabled=enabled,
                source=source,
                editable=not is_builtin,
                deletable=not is_builtin,
                raw_markdown=raw_text if is_builtin else render_skill_markdown(effective_parsed),
                updated_at=updated_at,
            )
        return records

    def _load_all_map(self) -> dict[str, SkillRecord]:
        disabled_builtins = self._read_disabled_builtins()
        builtins = self._load_dir(
            self.builtin_dir,
            source="builtin",
            disabled_builtins=disabled_builtins,
        )
        custom = self._load_dir(self.user_dir, source="custom")
        # Built-ins retain precedence on reserved slug names; custom entries live in separate slugs.
        merged = dict(builtins)
        for name, record in custom.items():
            if name not in merged:
                merged[name] = record
            else:
                logger.warning("Ignoring custom skill '%s' because a built-in skill owns that slug.", name)
        return merged

    def list_skills(self) -> list[SkillRecord]:
        merged = self._load_all_map()
        return [merged[name] for name in sorted(merged)]

    def list_enabled_skills(self) -> list[SkillRecord]:
        return [skill for skill in self.list_skills() if skill.enabled]

    def get_skill(self, name: str) -> SkillRecord | None:
        if not isinstance(name, str) or not SKILL_SLUG_RE.fullmatch(name):
            return None
        return self._load_all_map().get(name)

    def require_skill(self, name: str) -> SkillRecord:
        validated = validate_skill_slug(name)
        record = self._load_all_map().get(validated)
        if record is None:
            raise SkillNotFoundError(f"Skill '{validated}' was not found.")
        return record

    def _save_custom_parsed(self, parsed: ParsedSkill) -> SkillRecord:
        skill_file = _safe_skill_file(self.user_dir, parsed.name)
        rendered = render_skill_markdown(parsed)
        _write_text_atomic(skill_file, rendered)
        saved = self.get_skill(parsed.name)
        assert saved is not None
        return saved

    def create_skill(
        self,
        *,
        name: str,
        description: str,
        capabilities: list[str] | None = None,
        body: str,
        enabled: bool = True,
    ) -> SkillRecord:
        slug = validate_skill_slug(name)
        existing = self._load_all_map().get(slug)
        if existing is not None:
            if existing.source == "builtin":
                raise SkillConflictError(
                    f"Cannot create custom skill with reserved built-in name '{slug}'. Duplicate it instead."
                )
            raise SkillConflictError(f"A custom skill named '{slug}' already exists.")
        validated_caps = validate_capabilities(capabilities or [], registry=self._active_tool_registry())
        parsed = ParsedSkill(
            name=slug,
            description=validate_skill_description(description),
            capabilities=validated_caps,
            body=validate_skill_body(body),
            enabled=bool(enabled),
        )
        return self._save_custom_parsed(parsed)

    def import_skill_markdown(self, raw_markdown: str, *, enabled: bool | None = None) -> SkillRecord:
        parsed = parse_skill_markdown(
            raw_markdown,
            registry=self._active_tool_registry(),
            allow_unknown_capabilities=False,
        )
        effective_enabled = parsed.enabled if enabled is None else bool(enabled)
        return self.create_skill(
            name=parsed.name,
            description=parsed.description,
            capabilities=parsed.capabilities,
            body=parsed.body,
            enabled=effective_enabled,
        )

    def update_skill(
        self,
        name: str,
        *,
        description: str | None = None,
        capabilities: list[str] | None = None,
        body: str | None = None,
        enabled: bool | None = None,
        raw_markdown: str | None = None,
    ) -> SkillRecord:
        existing = self.require_skill(name)
        if existing.source == "builtin":
            raise SkillPermissionError("Built-in skills are read-only. Duplicate it into a custom skill to edit.")

        if raw_markdown is not None:
            parsed = parse_skill_markdown(
                raw_markdown,
                registry=self._active_tool_registry(),
                allow_unknown_capabilities=False,
            )
            if parsed.name != existing.name:
                raise SkillValidationError(
                    f"Frontmatter name '{parsed.name}' must match skill '{existing.name}'."
                )
            if enabled is not None:
                parsed = parsed.model_copy(update={"enabled": bool(enabled)})
            return self._save_custom_parsed(parsed)

        next_desc = validate_skill_description(description) if description is not None else existing.description
        next_caps = (
            validate_capabilities(capabilities, registry=self._active_tool_registry())
            if capabilities is not None
            else list(existing.capabilities)
        )
        next_body = validate_skill_body(body) if body is not None else existing.body
        next_enabled = existing.enabled if enabled is None else bool(enabled)
        return self._save_custom_parsed(
            ParsedSkill(
                name=existing.name,
                description=next_desc,
                capabilities=next_caps,
                body=next_body,
                enabled=next_enabled,
            )
        )

    def set_enabled(self, name: str, enabled: bool) -> SkillRecord:
        record = self.require_skill(name)
        if record.source == "builtin":
            disabled = self._read_disabled_builtins()
            if enabled:
                disabled.discard(record.name)
            else:
                disabled.add(record.name)
            self._write_disabled_builtins(disabled)
            refreshed = self.get_skill(record.name)
            assert refreshed is not None
            return refreshed
        return self.update_skill(record.name, enabled=bool(enabled))

    def _default_duplicate_slug(self, source_slug: str, existing: dict[str, SkillRecord]) -> str:
        suffix = "_custom"
        stem = source_slug[: 64 - len(suffix)]
        candidate = f"{stem}{suffix}"
        if candidate not in existing:
            return candidate
        for counter in range(2, 100):
            numbered_suffix = f"_custom_{counter}"
            stem = source_slug[: 64 - len(numbered_suffix)]
            candidate = f"{stem}{numbered_suffix}"
            if candidate not in existing:
                return candidate
        raise SkillConflictError(f"Could not allocate a unique copy name for '{source_slug}'.")

    def duplicate_skill(self, name: str, *, new_name: str | None = None) -> SkillRecord:
        source = self.require_skill(name)
        existing = self._load_all_map()
        target_slug = validate_skill_slug(new_name) if new_name is not None else self._default_duplicate_slug(source.name, existing)
        if target_slug in existing:
            raise SkillConflictError(f"A skill named '{target_slug}' already exists.")
        known_caps = valid_capability_ids(self._active_tool_registry())
        copied_caps = [cap for cap in source.capabilities if cap in known_caps]
        return self.create_skill(
            name=target_slug,
            description=source.description,
            capabilities=copied_caps,
            body=source.body,
            enabled=True,
        )

    def delete_skill(self, name: str) -> None:
        record = self.require_skill(name)
        if record.source == "builtin":
            raise SkillPermissionError("Built-in skills cannot be deleted. Disable it instead.")
        skill_file = _safe_skill_file(self.user_dir, record.name)
        skill_file.unlink(missing_ok=True)
        try:
            skill_file.parent.rmdir()
        except OSError:
            pass


skill_registry = SkillRegistry()
