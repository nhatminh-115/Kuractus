"""Verify conversation backup and restore through the packaged Windows API."""

import argparse
import json
import os
import socket
import subprocess
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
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
            try:
                yield base
            finally:
                request(base, "/v1/internal/desktop/shutdown", "POST")
                assert process.wait(timeout=30) == 0, "Packaged sidecar did not shut down cleanly."
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=15)


@contextmanager
def deepseek_fixture():
    class Handler(BaseHTTPRequestHandler):
        def reply(self, payload):
            message = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(message)))
            self.end_headers()
            self.wfile.write(message)

        def do_GET(self):
            assert self.path == "/models" and self.headers["Authorization"] == "Bearer ci-deepseek-sentinel"
            self.reply({"data": [{"id": "deepseek-v4-pro"}, {"id": "deepseek-flash"}]})

        def do_POST(self):
            assert self.path == "/chat/completions" and self.headers["Authorization"] == "Bearer ci-deepseek-sentinel"
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert payload["model"] == "deepseek-flash"
            assert payload["thinking"] == {"type": "disabled"}
            assert "reasoning_effort" not in payload
            if payload["messages"][-1]["content"] == "Check compacted history":
                history = [message["content"] for message in payload["messages"]]
                assert sum(
                    message.startswith(("Earlier conversation excerpts", "Earlier conversation summary ("))
                    for message in history
                ) == 1
                assert not any(message.startswith("Long transcript 0:") for message in history)
            self.reply({"choices": [{"message": {"content": "Packaged DeepSeek mock reply."}}]})

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as fixture:
        thread = Thread(target=fixture.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{fixture.server_port}"
        finally:
            fixture.shutdown()
            thread.join()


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

    env.pop("TAVILY_API_KEY", None)
    env["WEB_SEARCH_PROVIDER"] = "disabled"

    def operation(*args):
        completed = subprocess.run([str(sidecar), *map(str, args)], env=env, check=True,
                                   text=True, capture_output=True, timeout=90)
        return json.loads(completed.stdout.strip().splitlines()[-1])

    operation("--desktop-migrate")
    log = root / "packaged-api.log"
    with runtime(sidecar, env, log) as base:
        health, _ = request(base, "/health")
        assert health["version"] == "0.4.0" and health["desktop_mode"] is True
        search_test = "/v1/internal/desktop/web-search/test"
        try:
            urllib.request.urlopen(urllib.request.Request(base + search_test, method="POST"), timeout=5)
        except urllib.error.HTTPError as error:
            assert error.code == 401
        else:
            raise AssertionError("Packaged Web Search test route did not require a bearer token.")
        try:
            request(base, search_test, "POST")
        except urllib.error.HTTPError as error:
            assert error.code == 409
        else:
            raise AssertionError("Packaged Web Search test route did not enforce the disabled setting.")
        print("Packaged API version 0.4.0 and authenticated, disabled Tavily route verified.")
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
    with deepseek_fixture() as endpoint:
        deepseek_env = dict(env, MODEL_PROVIDER="deepseek", DEEPSEEK_API_KEY="ci-deepseek-sentinel",
                            DEEPSEEK_BASE_URL=endpoint, DEEPSEEK_MODEL_NAME="deepseek-flash")
        with runtime(sidecar, deepseek_env, log) as base:
            catalog, _ = request(base, "/v1/models")
            deepseek = next(entry for entry in catalog["providers"] if entry["id"] == "deepseek")
            assert deepseek["privacy_status"] == "cloud"
            assert [item["id"] for item in deepseek["models"]] == ["deepseek-flash", "deepseek-v4-pro"]
            turn = {
                "session_id": "packaged-deepseek-fixture", "message": "Reply with a short sentence.",
                "model_override": "deepseek:deepseek-flash", "reasoning_override": "instant",
            }
            response, _ = request(base, "/v1/chat", "POST", turn)
            assert response["status"] == "completed", response
            assert response["response"] == "Packaged DeepSeek mock reply.", response
            path = f"/v1/sessions/{turn['session_id']}"
            for index in range(8):
                response, _ = request(base, "/v1/chat", "POST", dict(
                    turn, message=f"Long transcript {index}: " + "Fixture context. " * 90,
                    client_turn_id=f"packaged-turn-{index}",
                ))
                assert response["status"] == "completed", response
            compacted, _ = request(base, f"{path}/context/compact", "POST")
            assert compacted["availability"] == "compacted", compacted
            assert compacted["strategy"] in {"llm_structured", "extractive"}, compacted
            assert compacted["after_estimated_tokens"] < compacted["before_estimated_tokens"]
            transcript, _ = request(base, path)
            earlier = transcript["messages"][1]
            request(base, "/v1/chat", "POST", dict(turn, message="Check compacted history", client_turn_id="packaged-compact"))
            recorded, _ = request(base, "/v1/chat/turns/packaged-deepseek-fixture/packaged-compact")
            assert recorded["status"] == "completed"
            branch_path = f"{path}/branches"
            fork, _ = request(base, branch_path, "POST", {"message_id": earlier["id"]})
            repeated_fork, _ = request(base, branch_path, "POST", {"message_id": earlier["id"]})
            assert fork["id"] == repeated_fork["id"]
            fork_detail, _ = request(base, f"/v1/sessions/{fork['id']}")
            assert [message["content"] for message in fork_detail["messages"]] == [turn["message"], earlier["content"]]
            request(base, f"/v1/sessions/{fork['id']}", "DELETE")
    print("Packaged DeepSeek model discovery and Instant inference verified with deterministic HTTP.")
    print("Packaged turn recovery, context compaction and independent branch lifecycle verified.")
    print("Packaged restore verified: 3 snapshot sessions, 10 removed sessions, all pages, 2 clean restarts, safety backup retained.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sidecar", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="kuractus-restore-acceptance-") as directory:
        verify(args.sidecar.resolve(strict=True), Path(directory))
