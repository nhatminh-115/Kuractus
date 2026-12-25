"""Unit tests for isolated file-backed Project Memory and instruction loader."""

from __future__ import annotations

from pathlib import Path
import pytest

from app.memory.project_memory import (
    MAX_PROJECT_MEMORY_BODY_CHARS,
    MAX_PROJECT_MEMORY_DESCRIPTION_CHARS,
    MAX_PROJECT_MEMORY_FILES,
    PROJECT_MEMORY_INDEX_FILENAME,
    ProjectMemoryLimitError,
    ProjectMemoryStore,
    ProjectMemoryValidationError,
    derive_project_memory_key,
    load_project_instruction_file,
)


def test_project_memory_crud_isolation_and_index(tmp_path: Path):
    store = ProjectMemoryStore(root_dir=tmp_path)

    # Identical topic slugs in different projects are strictly isolated.
    rec_a, action_a = store.upsert_memory(
        project_name="Alpha App",
        name="architecture_stack",
        memory_type="architecture",
        description="Alpha uses FastAPI and React.",
        content="Alpha backend is FastAPI + SQLite.",
    )
    rec_b, action_b = store.upsert_memory(
        project_name="Beta App",
        name="architecture_stack",
        memory_type="architecture",
        description="Beta uses Go and HTMX.",
        content="Beta backend is Go + Postgres.",
    )
    assert action_a == "created"
    assert action_b == "created"
    assert derive_project_memory_key("Alpha App") != derive_project_memory_key("Beta App")

    # Even case/separator variants stay completely isolated.
    store.upsert_memory(
        project_name="alpha_app",
        name="architecture_stack",
        memory_type="convention",
        description="Underscore variant.",
        content="Separate namespace.",
    )

    assert store.get_memory("Alpha App", "architecture_stack").content == "Alpha backend is FastAPI + SQLite."
    assert store.get_memory("Beta App", "architecture_stack").content == "Beta backend is Go + Postgres."
    assert store.get_memory("alpha_app", "architecture_stack").content == "Separate namespace."

    # Deterministic PROJECT_MEMORY.md ordering: architecture -> decision -> convention -> status
    store.upsert_memory("Alpha App", "active_bug", "status", "Fix flaky SSE.", "Track reconnection edge case.")
    store.upsert_memory("Alpha App", "adr_db", "decision", "Stay on SQLite.", "Single-user desktop simplicity.")
    store.upsert_memory("Alpha App", "test_cmd", "convention", "Use pytest.", "Run pytest tests/unit.")

    index_md = store.render_index("Alpha App")
    idx_file = tmp_path / derive_project_memory_key("Alpha App") / PROJECT_MEMORY_INDEX_FILENAME
    assert idx_file.is_file()
    assert idx_file.read_text(encoding="utf-8") == index_md

    pos_arch = index_md.index("## Architecture & Topology")
    pos_dec = index_md.index("## Decisions (ADRs)")
    pos_conv = index_md.index("## Conventions & Commands")
    pos_stat = index_md.index("## Active Status & Next Steps")
    assert pos_arch < pos_dec < pos_conv < pos_stat

    # Deleting from Alpha never affects Beta.
    assert store.delete_memory("Alpha App", "architecture_stack") is True
    assert store.get_memory("Alpha App", "architecture_stack") is None
    assert store.get_memory("Beta App", "architecture_stack") is not None


def test_project_memory_validation_caps_and_secret_rejection(tmp_path: Path):
    store = ProjectMemoryStore(root_dir=tmp_path)

    # Path traversal & reserved index slug rejected
    for bad_slug in ("../escape", "sub/dir", "UPPER", "project_memory", "project-memory", ""):
        with pytest.raises(ProjectMemoryValidationError):
            store.upsert_memory("Proj", bad_slug, "status", "Desc", "Body")

    # Empty / NUL project name rejected
    with pytest.raises(ProjectMemoryValidationError):
        store.upsert_memory("   ", "valid_slug", "status", "Desc", "Body")
    with pytest.raises(ProjectMemoryValidationError):
        store.upsert_memory("bad\x00name", "valid_slug", "status", "Desc", "Body")

    # Secret patterns rejected in both description and content
    with pytest.raises(ProjectMemoryValidationError):
        store.upsert_memory("Proj", "secret_key", "decision", "Use sk-1234567890abcdefghijklmnop", "Body")
    with pytest.raises(ProjectMemoryValidationError):
        store.upsert_memory("Proj", "gh_token", "convention", "Token note", "GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz")

    # Length caps enforced
    with pytest.raises(ProjectMemoryValidationError):
        store.upsert_memory("Proj", "long_desc", "status", "x" * (MAX_PROJECT_MEMORY_DESCRIPTION_CHARS + 1), "Body")
    with pytest.raises(ProjectMemoryValidationError):
        store.upsert_memory("Proj", "long_body", "status", "Desc", "x" * (MAX_PROJECT_MEMORY_BODY_CHARS + 1))

    # 50-file cap per project enforced, while another project still has its own 50 slots
    for i in range(MAX_PROJECT_MEMORY_FILES):
        store.upsert_memory("FullProj", f"topic_{i:02d}", "convention", f"Topic {i}", f"Body {i}")
    with pytest.raises(ProjectMemoryLimitError):
        store.upsert_memory("FullProj", "topic_overflow", "convention", "Overflow", "Too many")

    # Updating existing topic in full project still succeeds
    _, action = store.upsert_memory("FullProj", "topic_00", "convention", "Updated 0", "New body")
    assert action == "updated"

    # Separate project is unaffected by FullProj hitting its cap
    _, other_action = store.upsert_memory("OtherProj", "topic_00", "architecture", "Fresh", "Independent quota")
    assert other_action == "created"


def test_load_project_instruction_file_prefers_kuractus_md_and_bounds(tmp_path: Path):
    assert load_project_instruction_file(None) == (None, None)
    assert load_project_instruction_file(tmp_path / "missing") == (None, None)
    assert load_project_instruction_file(tmp_path) == (None, None)

    agents_file = tmp_path / "AGENTS.md"
    agents_file.write_text("Follow AGENTS rules.", encoding="utf-8")
    assert load_project_instruction_file(tmp_path) == ("AGENTS.md", "Follow AGENTS rules.")

    kuractus_file = tmp_path / "KURACTUS.md"
    kuractus_file.write_text("A" * 200, encoding="utf-8")
    name, body = load_project_instruction_file(tmp_path, max_chars=80)
    assert name == "KURACTUS.md"
    assert body is not None
    assert len(body) <= 80
    assert "truncated" in body
