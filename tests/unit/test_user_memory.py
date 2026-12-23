"""Unit tests for transparent file-backed Global User Memory."""

from __future__ import annotations

from pathlib import Path
import pytest

from app.memory.user_memory import (
    MAX_USER_MEMORY_BODY_CHARS,
    MAX_USER_MEMORY_DESCRIPTION_CHARS,
    MAX_USER_MEMORY_FILES,
    MAX_USER_MEMORY_INDEX_LINES,
    USER_MEMORY_INDEX_FILENAME,
    UserMemoryLimitError,
    UserMemoryStore,
    UserMemoryValidationError,
)


def test_user_memory_crud_and_deterministic_index_rebuild(tmp_path: Path):
    store = UserMemoryStore(memory_dir=tmp_path / "user")

    rec_ref, act_ref = store.upsert_memory(
        name="repo_layout",
        memory_type="reference",
        description="Backend lives in app/ and desktop UI in web/.",
        content="- Backend: `app/`\n- Frontend: `web/`",
    )
    assert act_ref == "created"
    assert rec_ref.memory_type == "reference"

    rec_fb, act_fb = store.upsert_memory(
        name="always_set_timers",
        memory_type="feedback",
        description="Always attach timers to shell background tasks.",
        content="**Rule:** Set timers.\n**Why:** Avoid hangs.\n**When to apply:** Every shell task.",
    )
    assert act_fb == "created"

    rec_user, act_user = store.upsert_memory(
        name="user_os",
        memory_type="user",
        description="Runs Windows 11 with PowerShell 5.1.",
        content="Prefers concise Vietnamese/English replies.",
    )
    assert act_user == "created"

    # Update existing topic (reuses slug -> updated, no duplicate)
    rec_user2, act_user2 = store.upsert_memory(
        name="user_os",
        memory_type="user",
        description="Runs Windows 11 with PowerShell 5.1 and WSL2.",
        content="Prefers concise replies.",
    )
    assert act_user2 == "updated"
    assert rec_user2.description == "Runs Windows 11 with PowerShell 5.1 and WSL2."

    # Deterministic order: user -> feedback -> reference
    all_items = store.list_memories()
    assert [m.name for m in all_items] == ["user_os", "always_set_timers", "repo_layout"]
    assert [m.name for m in store.list_memories("feedback")] == ["always_set_timers"]

    index_file = tmp_path / "user" / USER_MEMORY_INDEX_FILENAME
    assert index_file.is_file()
    index_text = index_file.read_text(encoding="utf-8")
    assert index_text.index("user_os") < index_text.index("always_set_timers") < index_text.index("repo_layout")
    assert len(index_text.splitlines()) <= MAX_USER_MEMORY_INDEX_LINES

    # Delete removes file and updates MEMORY.md
    assert store.delete_memory("repo_layout") is True
    assert store.delete_memory("repo_layout") is False
    assert store.get_memory("repo_layout") is None
    assert "repo_layout" not in index_file.read_text(encoding="utf-8")


@pytest.mark.parametrize("bad_slug", ["../escape", "MEMORY", "memory", "UpperCase", "has space", "", "a/b"])
def test_user_memory_rejects_invalid_and_reserved_slugs(tmp_path: Path, bad_slug: str):
    store = UserMemoryStore(memory_dir=tmp_path / "user")
    with pytest.raises(UserMemoryValidationError):
        store.upsert_memory(
            name=bad_slug,
            memory_type="user",
            description="Valid description",
            content="Valid content",
        )


def test_user_memory_rejects_secrets_and_enforces_size_and_file_caps(tmp_path: Path):
    store = UserMemoryStore(memory_dir=tmp_path / "user")

    for secret_sample in (
        "key=sk-1234567890abcdefghijklmnop",
        "tok=ghp_1234567890abcdefghij1234",
        "aws=AKIA1234567890ABCDEF",
        "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    ):
        with pytest.raises(UserMemoryValidationError, match="secret"):
            store.upsert_memory(
                name="bad_secret",
                memory_type="user",
                description="Should fail",
                content=secret_sample,
            )

    with pytest.raises(UserMemoryValidationError, match="secret"):
        store.upsert_memory(
            name="bad_secret_desc",
            memory_type="user",
            description="Token sk-1234567890abcdefghijklmnop",
            content="Safe body",
        )

    with pytest.raises(UserMemoryValidationError):
        store.upsert_memory(
            name="too_long_desc",
            memory_type="user",
            description="d" * (MAX_USER_MEMORY_DESCRIPTION_CHARS + 1),
            content="Safe body",
        )

    with pytest.raises(UserMemoryValidationError):
        store.upsert_memory(
            name="too_long_body",
            memory_type="user",
            description="Valid",
            content="x" * (MAX_USER_MEMORY_BODY_CHARS + 1),
        )

    for idx in range(MAX_USER_MEMORY_FILES):
        store.upsert_memory(
            name=f"topic_{idx:02d}",
            memory_type="reference",
            description=f"Topic {idx}",
            content=f"Body {idx}",
        )

    with pytest.raises(UserMemoryLimitError):
        store.upsert_memory(
            name="topic_overflow",
            memory_type="reference",
            description="Overflow",
            content="Should exceed 50 file cap",
        )

    # Updating an existing file still succeeds when at the 50-file cap.
    _, action = store.upsert_memory(
        name="topic_00",
        memory_type="reference",
        description="Updated topic 0",
        content="Updated body 0",
    )
    assert action == "updated"
