"""Unit tests for SKILL.md parser, validator, 2-tier SkillRegistry, and orchestrator wiring."""

from __future__ import annotations

from pathlib import Path
import pytest

from app.core.errors import ToolError
from app.core.settings import resolve_user_skills_dir, settings
from app.orchestrator import skills_registry as sr_mod
from app.orchestrator.skills_registry import (
    ParsedSkill,
    SkillConflictError,
    SkillPermissionError,
    SkillRegistry,
    SkillValidationError,
    parse_skill_markdown,
    render_skill_markdown,
)
from app.orchestrator.task_skills import build_prepare_task_tool, prepare_task, skill_catalog
from app.tools.registry import ToolRegistry


def test_resolve_user_skills_dir_precedence(monkeypatch, tmp_path: Path):
    explicit = tmp_path / "custom-skills"
    desktop = tmp_path / "desktop-data"
    workspace = tmp_path / "work" / "workspace"

    monkeypatch.setattr(settings, "AURA_SKILLS_DIR", explicit)
    monkeypatch.setattr(settings, "AURA_DESKTOP_LOCAL_DATA_DIR", desktop)
    monkeypatch.setattr(settings, "AURA_WORKSPACE_ROOT", workspace)
    assert resolve_user_skills_dir() == explicit.resolve()

    monkeypatch.setattr(settings, "AURA_SKILLS_DIR", None)
    assert resolve_user_skills_dir() == (desktop / "skills").resolve()

    monkeypatch.setattr(settings, "AURA_DESKTOP_LOCAL_DATA_DIR", None)
    assert resolve_user_skills_dir() == (workspace.parent / ".kuractus" / "skills").resolve()


def test_builtin_five_skills_load_with_expected_capabilities(tmp_path: Path):
    reg = SkillRegistry(user_dir=tmp_path / "skills")
    skills = reg.list_skills()
    names = [item.name for item in skills]
    assert names == sorted(names)
    assert names == ["artifacts", "coding", "research", "web_research", "writing"]

    by_name = {item.name: item for item in skills}
    assert by_name["coding"].capabilities == [
        "workspace.files.read",
        "workspace.files.write",
        "sandbox.execute",
        "code_graph.context",
        "code_graph.query",
        "code_graph.impact",
        "code_graph.trace",
    ]
    assert by_name["research"].capabilities == [
        "research.search",
        "research.sources.read",
        "research.evidence.extract",
        "research.claims.write",
    ]
    assert by_name["web_research"].capabilities == ["web.search", "web.fetch"]
    assert by_name["artifacts"].capabilities == ["workspace.artifacts"]
    assert by_name["writing"].capabilities == ["workspace.files.read", "workspace.files.write"]
    assert all(item.source == "builtin" and not item.editable and not item.deletable for item in skills)
    assert "data-filter=\"results\"" in by_name["artifacts"].body
    assert "[citation label](cite:w-" in by_name["web_research"].body


def test_frontmatter_roundtrip_and_zero_dependency_fallback(monkeypatch):
    parsed_in = ParsedSkill(
        name="api_audit",
        description="Activate when auditing REST endpoints and OpenAPI contracts.",
        capabilities=["workspace.files.read", "sandbox.execute"],
        body="## Audit Steps\n1. Inspect routes.\n2. Run contract tests.",
        enabled=True,
    )
    rendered = render_skill_markdown(parsed_in)
    round_tripped = parse_skill_markdown(rendered)
    assert round_tripped == parsed_in

    # Test zero-dependency parser fallback when PyYAML is absent
    monkeypatch.setattr(sr_mod, "yaml", None)
    fallback_rendered = render_skill_markdown(parsed_in)
    fallback_parsed = parse_skill_markdown(fallback_rendered)
    assert fallback_parsed == parsed_in


def test_parse_handles_allowed_tools_and_instruction_only_skills():
    tool_reg = ToolRegistry()
    # Omitted capabilities -> instruction-only skill
    pure_raw = "---\nname: tone_guide\ndescription: Apply concise technical tone.\n---\n\nKeep paragraphs short."
    pure = parse_skill_markdown(pure_raw, registry=tool_reg)
    assert pure.capabilities == []
    assert pure.enabled is True

    # allowed-tools supporting both tool names and capability IDs
    allowed_raw = (
        "---\n"
        "name: web_verifier\n"
        "description: Verify claims on public pages.\n"
        "allowed-tools: web_search web.fetch read_workspace_file\n"
        "---\n\n"
        "Fetch primary sources."
    )
    mapped = parse_skill_markdown(allowed_raw, registry=tool_reg)
    assert mapped.capabilities == ["web.search", "web.fetch", "workspace.files.read"]


@pytest.mark.parametrize(
    "bad_raw",
    [
        "No frontmatter here",
        "---\nname: ../escape\ndescription: Bad path.\n---\nBody",
        "---\nname: InvalidUpper\ndescription: Bad slug.\n---\nBody",
        "---\nname: valid_slug\ndescription: \n---\nBody",
        "---\nname: valid_slug\ndescription: Ok\n---\n   \n",
        "---\nname: valid_slug\ndescription: Ok\ncapabilities:\n  - invented.capability\n---\nBody",
    ],
)
def test_parse_rejects_invalid_slug_traversal_empty_fields_and_unknown_capabilities(bad_raw: str):
    tool_reg = ToolRegistry()
    with pytest.raises(SkillValidationError):
        parse_skill_markdown(bad_raw, registry=tool_reg)


def test_skill_registry_crud_enable_persistence_and_orchestrator_progressive_disclosure(tmp_path: Path):
    tool_reg = ToolRegistry()
    user_dir = tmp_path / "skills"
    reg = SkillRegistry(user_dir=user_dir, registry=tool_reg)

    created = reg.create_skill(
        name="sec_review",
        description="Activate when performing focused security code reviews.",
        capabilities=["workspace.files.read"],
        body="## Security Review\nCheck boundary validation and secret handling thoroughly.",
    )
    assert created.source == "custom"
    assert created.editable is True
    assert created.deletable is True
    assert (user_dir / "sec_review" / "SKILL.md").is_file()

    # Duplicate built-in 'coding' clones safely with known available capabilities
    dup = reg.duplicate_skill("coding")
    assert dup.name == "coding_custom"
    assert dup.source == "custom"
    assert "workspace.files.read" in dup.capabilities

    # Disable built-in 'writing' and check persistence in .skill_state.json
    reg.set_enabled("writing", False)
    assert (user_dir / ".skill_state.json").is_file()
    reloaded = SkillRegistry(user_dir=user_dir, registry=tool_reg)
    enabled_names = [s.name for s in reloaded.list_enabled_skills()]
    assert "writing" not in enabled_names
    assert "sec_review" in enabled_names
    assert enabled_names == sorted(enabled_names)

    # Progressive disclosure: catalog includes frontmatter metadata ONLY (never full body)
    catalog = skill_catalog(tool_reg, reloaded)
    assert "sec_review: Activate when performing focused security code reviews." in catalog
    assert "Check boundary validation and secret handling thoroughly." not in catalog
    assert "writing:" not in catalog

    # Dynamic prepare_task enum reflects enabled skills in sorted order
    prepare_tool = build_prepare_task_tool(reloaded)
    assert prepare_tool.parameters["properties"]["skills"]["items"]["enum"] == enabled_names

    # Executing prepare_task loads full Markdown body and authorizes scoped tools
    state = {"autonomous_task": True, "execution_constraints": {}, "public_web_tainted": False}
    assessment, output = prepare_task(
        state,
        {"intent": "Audit auth", "complexity": "simple", "skills": ["sec_review"]},
        tool_reg,
        active_skills=reloaded,
    )
    assert assessment["capabilities"] == ["workspace.files.read"]
    assert "## Security Review" in output
    assert "read_workspace_file" in output

    # Disabled built-in skill cannot be loaded
    with pytest.raises(ToolError, match="unavailable or disabled"):
        prepare_task(
            state,
            {"intent": "Draft", "complexity": "simple", "skills": ["writing"]},
            tool_reg,
            active_skills=reloaded,
        )

    # Built-ins are protected from edit/delete/name collision
    with pytest.raises(SkillConflictError):
        reloaded.create_skill(name="coding", description="Override", capabilities=[], body="No")
    with pytest.raises(SkillPermissionError):
        reloaded.update_skill("coding", description="Attempt overwrite")
    with pytest.raises(SkillPermissionError):
        reloaded.delete_skill("coding")

    reloaded.delete_skill("sec_review")
    assert reloaded.get_skill("sec_review") is None
