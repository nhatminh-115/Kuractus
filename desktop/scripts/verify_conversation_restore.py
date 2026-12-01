"""Verify conversation backup and restore through the packaged Windows API."""

import argparse
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from pathlib import Path


TOKEN = "isolated-kuractus-restore-acceptance-token"


def request(base, path, method="GET", data=None):
    headers = {"Authorization": f"Bearer {TOKEN}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    with urllib.request.urlopen(
        urllib.request.Request(base + path, method=method, headers=headers,
                               data=json.dumps(data).encode() if data is not None else None),
        timeout=5,
    ) as response:
        payload = response.read()
        return (json.loads(payload) if payload else None), response.headers


def sessions(base):
    result = {}
    cursor = None
    while True:
        params = {"page_size": 2}
        if cursor:
            params["cursor"] = cursor
        page, headers = request(base, "/v1/sessions?" + urllib.parse.urlencode(params))
        for session in page:
            assert session["id"] not in result, "Session appeared twice in pagination"
            result[session["id"]] = session
        cursor = headers.get("X-Next-Cursor")
        if not cursor:
            return result


@contextmanager
def runtime(sidecar, env, log_path):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    with log_path.open("ab") as log:
        process = subprocess.Popen(
            [str(sidecar), "--desktop-serve", "--port", str(port)],
            env=env, stdout=log, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline and process.poll() is None:
                try:
                    request(base, "/ready")
                except OSError:
                    time.sleep(0.25)
                    continue
                break
            else:
                raise RuntimeError("Packaged sidecar failed to become ready.")
            yield base
            request(base, "/v1/internal/desktop/shutdown", "POST")
            assert process.wait(timeout=30) == 0, "Packaged sidecar did not shut down cleanly."
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)


def verify(sidecar: Path, root: Path):
    database = root / "kuractus.sqlite3"
    workspace = root / "workspace"
    config = root / "config"
    workspace.mkdir()
    config.mkdir()
    checkpoint = root / "checkpoints" / "aura_checkpoints.db"
    checkpoint.parent.mkdir()
    env = dict(os.environ, DESKTOP_MODE="true", AURA_API_TOKEN=TOKEN,
               DATABASE_URL=f"sqlite+aiosqlite:///{database.as_posix()}",
               AURA_DESKTOP_LOCAL_DATA_DIR=str(root), AURA_DESKTOP_CONFIG_DIR=str(config),
               AURA_WORKSPACE_ROOT=str(workspace), CHECKPOINT_DB_PATH=str(checkpoint),
               MCP_CONFIG_PATH=str(config / "mcp_servers.json"), MODEL_PROVIDER="unconfigured")

    def operation(*args):
        completed = subprocess.run([str(sidecar), *map(str, args)], env=env, check=True,
                                   text=True, capture_output=True, timeout=90)
        return json.loads(completed.stdout.strip().splitlines()[-1])

    operation("--desktop-migrate")
    log = root / "packaged-api.log"
    with runtime(sidecar, env, log) as base:
        for i in range(3):
            created, _ = request(base, "/v1/sessions", "POST", {
                "title": f"Snapshot conversation {i}", "project_name": "Test project" if i else None,
            })
            detail, _ = request(base, f"/v1/sessions/{created['id']}")
            assert detail["messages"] == []
        before = sessions(base)
        assert len(before) == 3

    archive = root / "snapshot-a.aurabackup"
    operation("--desktop-backup", archive)
    with runtime(sidecar, env, log) as base:
        new_ids = set()
        for i in range(10):
            created, _ = request(base, "/v1/sessions", "POST", {"title": f"Disposable conversation {i}"})
            new_ids.add(created["id"])
        assert len(new_ids) == 10 and set(sessions(base)) == set(before) | new_ids

    restored = operation("--desktop-restore", archive)
    assert restored["restored"] and Path(restored["safety_backup"]).is_file()
    for _ in range(2):
        with runtime(sidecar, env, log) as base:
            assert sessions(base) == before
            for session_id in new_ids:
                try:
                    request(base, f"/v1/sessions/{session_id}")
                except urllib.error.HTTPError as error:
                    assert error.code == 404
                else:
                    raise AssertionError("A post-snapshot session still exists.")
    print("Packaged restore verified: 3 snapshot sessions, 10 removed sessions, all pages, 2 clean restarts, safety backup retained.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sidecar", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="kuractus-restore-acceptance-") as directory:
        verify(args.sidecar.resolve(strict=True), Path(directory))
