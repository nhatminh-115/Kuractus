from __future__ import annotations

import json
import tomllib
from pathlib import Path

from app.core.settings import Settings
from desktop.data_backup import APPLICATION_VERSION


ROOT = Path(__file__).resolve().parents[2]
RELEASE_VERSION = "0.3.0"


def test_api_desktop_installer_backup_and_web_versions_agree():
    pyproject = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    cargo = tomllib.loads((ROOT / "desktop/src-tauri/Cargo.toml").read_text(encoding="utf-8"))
    cargo_lock = tomllib.loads((ROOT / "desktop/src-tauri/Cargo.lock").read_text(encoding="utf-8"))
    tauri = json.loads((ROOT / "desktop/src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
    package = json.loads((ROOT / "web/package.json").read_text(encoding="utf-8"))
    package_lock = json.loads((ROOT / "web/package-lock.json").read_text(encoding="utf-8"))
    desktop_crate = next(item for item in cargo_lock["package"] if item["name"] == "kuractus-desktop")

    assert pyproject["project"]["version"] == RELEASE_VERSION
    assert Settings(_env_file=None).APP_VERSION == RELEASE_VERSION
    assert APPLICATION_VERSION == RELEASE_VERSION
    assert cargo["package"]["version"] == RELEASE_VERSION
    assert desktop_crate["version"] == RELEASE_VERSION
    assert tauri["version"] == RELEASE_VERSION
    assert package["version"] == RELEASE_VERSION
    assert package_lock["version"] == RELEASE_VERSION
    assert package_lock["packages"][""]["version"] == RELEASE_VERSION


def test_legacy_credential_namespace_remains_stable_for_upgrade_compatibility():
    runtime = (ROOT / "desktop/src-tauri/src/runtime.rs").read_text(encoding="utf-8")
    tauri = json.loads((ROOT / "desktop/src-tauri/tauri.conf.json").read_text(encoding="utf-8"))

    assert 'const SERVICE_NAME: &str = "com.aura.personal.desktop";' in runtime
    assert tauri["identifier"] == "com.aura.personal.desktop"
