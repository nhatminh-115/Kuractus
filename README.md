# Kuractus — Personal Intelligence Workspace

> **Production-grade personal AI agent runtime with persistent memory, capability-based security, durable LangGraph orchestration, and native human-in-the-loop authorization.**

The product vision, v1 objectives, release acceptance criteria, and finite roadmap are defined in [Kuractus Product Vision and Personal v1 Roadmap](docs/PRODUCT_VISION_AND_V1_ROADMAP.md).

---

## Architecture Overview

Kuractus is designed as a stateful, predictable operating process rather than an ephemeral completion chatbot.

The web app presents a persistent workspace with **Home, Library, Notes, Study,
Automations, and Projects**. A project is one reusable workspace tab; its
Overview, Chat, Board, Split, and Files are views within that project. Chat and
Board share the persisted project conversation graph. External Library files
are referenced and indexed rather than moved into a Kuractus-managed vault.

```
                                      +---------------------------------------------+
                                      |            FastAPI Gateway (/v1)            |
                                      +---------------------------------------------+
                                                             |
                                                             v
+------------------------+             +---------------------------------------------+
|    PostgreSQL 16       |<----------->|        LangGraph Personal Orchestrator      |
|  (Memory, Runs, Trace) |             |  (Checkpointer: AsyncSqliteSaver / Memory)   |
+------------------------+             +---------------------------------------------+
                                                |                   |             |
                                                v                   v             v
                                     +--------------------+ +---------------+ +------------------+
                                     | ModelRouter (LLM)  | | MemoryService | | CapabilityEngine |
                                     | (OpenAI/Mock/Local)| | (5-Tier Store)| | & Approval Layer |
                                     +--------------------+ +---------------+ +------------------+
                                                                                  |
                                                                                  v
                                                                      +-----------------------+
                                                                      | Tool Runtime & Sandbox|
                                                                      | (Strict Path Jail)    |
                                                                      +-----------------------+
```

### Core Subsystems

1. **Personal Orchestrator (LangGraph):**
   - Pure state machine compiling discrete nodes: `load_context` -> `reason` -> `route_decision` -> `execute_tool` -> `verify_result` -> `update_memory`.
   - **Durable Interruption:** Approval-gated actions call `interrupt()`, persisting LangGraph state to `AsyncSqliteSaver`. Kuractus resumes through `Command(resume=...)` using the run ID as the graph thread ID.
   - **Canonical Message Schema:** True multi-turn conversation turns (`system`, `user`, `assistant(tool_calls=...)`, `tool(tool_call_id=...)`, `assistant`).

2. **Multi-Tier Memory Architecture:**
   - **Working Memory:** Active session conversation history and turn state.
   - **Episodic Memory:** Structured chronological summaries of past turns and tool executions.
   - **Semantic Memory:** Declarative knowledge base with vector embeddings (`pgvector`).
   - **Profile Memory:** Persistent user preferences and identity facts.
   - **Project Memory:** Contextual facts scoped to specific workspaces.

3. **Capability & Human-in-the-Loop Approval:**
   - Tools declare required capabilities (`filesystem.read`, `filesystem.write`, `shell.execute`).
   - Low-risk read actions execute automatically; high-risk write/mutation actions trigger approval.
   - Idempotent approval creation and single-terminal event guarantee.

4. **Hardened Workspace Sandbox:**
   - Confined strictly to `AURA_WORKSPACE_ROOT`.
   - Rejects null bytes (`\0`), absolute path escapes, nested traversals (`../../`), and Windows junction/symlink escapes.

5. **Observability & Audit Tracing:**
   - Granular event timeline (`run_events` table) tracking `request_received`, `context_loaded`, `model_called`, `approval_requested`, `approval_granted`, `tool_executed`, `response_generated`, `memory_updated`, `run_completed`.
   - Explicit failure categorization: `tool_failure`, `provider_failure`, `permission_failure`, `approval_rejection`, `graph_failure`.

---

## Quickstart & Setup

### Prerequisites
- Docker with the Docker Compose plugin for the all-in-one local application
- Python 3.12+ and PostgreSQL with `pgvector` (or SQLite) for direct backend development
- Node.js and npm for frontend development with Vite

### Installation
```powershell
# Clone repository
git clone https://github.com/nhatminh-115/Kuractus.git kuractus
cd kuractus

# Create a Python 3.12 virtual environment
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1

# Install dependencies
pip install -e .
```

### Configuration
Create or modify `.env` (the setting is named `DATABASE_URL`):
```env
DATABASE_URL=sqlite+aiosqlite:///./aura.db
AURA_WORKSPACE_ROOT=./workspace
MODEL_PROVIDER=mock
OPENAI_API_KEY=
```

For hosted inference, set `MODEL_PROVIDER=openai` and put a real key in
`OPENAI_API_KEY`. Keep it empty for mock or local-provider use; a placeholder
string is treated as a configured credential by the model catalog.
OpenAI-compatible chat requests use `MODEL_REQUEST_TIMEOUT_SECONDS` (60
seconds by default, maximum 600) to accommodate slower local inference when
needed.

For PostgreSQL, set `DATABASE_URL` to a `postgresql+asyncpg://...` URL. The
included Docker Compose file builds the React frontend into the API image, starts
PostgreSQL and the API service, serves the frontend from the same origin, applies
Alembic migrations to `head`, and then starts the API. This automatic migration
step is scoped to the single-service Compose setup; deployments using the image
directly should run `python -m alembic upgrade head` as a separate release step.
Compose reads this `.env` file and forwards the model, embedding, research, and
CORS settings to the API container. The model provider stays `mock` unless you
configure a live provider. `OPENAI_API_KEY` is passed only to the API container;
it is not available to the web app. For Ollama or LM Studio running on the host,
set `OLLAMA_BASE_URL` or `LMSTUDIO_BASE_URL` to a `host.docker.internal` URL;
Compose maps that hostname to the host so discovery keeps these providers
classified as local. After changing provider settings, recreate the API container with
`docker compose up -d --force-recreate aura-app` so it receives the new values.
Compose persists PostgreSQL data, LangGraph checkpoints, and sandbox workspace
files in separate named volumes (`postgres_data`, `checkpoint_data`, and
`workspace_data`). The database and checkpoint are required to restore a
durable run; include all three volumes to recover the full workspace.

For a production-style local run with the browser interface, start the stack with:

```powershell
docker compose up -d --build
```

Then open `http://localhost:8000`. The API container serves both the built Kuractus UI
and its `/v1` API, so a separate Vite server is not needed for this setup. Stop the
services with `docker compose down`; named data volumes remain available for the
next start.

Create and verify a point-in-time archive of all three stores with
[`scripts/backup_compose.py`](scripts/backup_compose.py). See
[`docs/compose-backup.md`](docs/compose-backup.md) for the restore procedure.
When running directly against the default local SQLite configuration, use
[`scripts/backup_local.py`](scripts/backup_local.py) instead; see
[`docs/local-backup.md`](docs/local-backup.md) for its offline backup and
restore procedure.

---

## Running the Server

Start the FastAPI application with Uvicorn:
```powershell
$env:PYTHONPATH="."
uvicorn app.api.server:app --host 127.0.0.1 --port 8000 --reload
```

For frontend development with Vite hot reload, start the web app in a second terminal:
```powershell
cd web
npm ci
npm run dev
```

Open `http://localhost:5173`. Vite proxies `/v1` requests to the API at
`http://127.0.0.1:8000`.

The API and PostgreSQL ports in Docker Compose are also bound to loopback.
`CORS_ALLOWED_ORIGINS` accepts a comma-separated list for the browser UI; its
default allows the local Vite origins only. By default, Kuractus is an unauthenticated
single-user local service and should stay on loopback. For a deployment that
accepts network requests, configure a strong shared `AURA_API_TOKEN` with at
least 32 ASCII characters matching [HTTP Bearer token syntax](https://www.rfc-editor.org/rfc/rfc6750.html#section-2.1), and TLS. Generate a
random token with:

    python -c "import secrets; print(secrets.token_urlsafe(32))"

Store the generated value in the environment or a secret manager; do not commit
it to Git. When configured, the token protects API, OpenAPI, and documentation routes,
except automation webhook URLs, which keep using their own per-automation bearer
secrets. `/health`, `/ready`, and CORS preflight remain available for probes
and browser setup. When the production UI is packaged, its shell and static assets
remain public so the token-entry dialog can load; the API, OpenAPI, and documentation
routes stay protected. The web app asks for the token and keeps it in the current
tab's session storage. The shared token is an access gate, not separate user
identity or project isolation. Requests with bodies larger than 10 MiB are
rejected with HTTP 413 before endpoint parsing. Responses under `/v1/` send
`Cache-Control: no-store`, including authorization and validation errors, so
browser and intermediary caches do not retain personal API responses.

Before using sandbox execution, build the trusted local image once:
```powershell
docker build -t aura-coding-sandbox:latest -f docker/coding_sandbox.Dockerfile .
```
Kuractus does not pull a missing sandbox image automatically. If you set
`AURA_SANDBOX_IMAGE`, build or provide that trusted image locally first.

Interactive OpenAPI documentation is available at:
- Swagger UI: `http://localhost:8000/docs`
- ReDoc: `http://localhost:8000/redoc`

---

## Running Tests

The test suite uses the development dependencies declared in `pyproject.toml`. In the active Python 3.12 environment, install that extra before running pytest:

```powershell
pip install -e ".[dev]"
```

Run the complete test suite:
```powershell
pytest -v
```

Run specific test categories:
```powershell
# Unit tests
pytest tests/unit/ -v

# Integration tests (including restart durability across processes)
pytest tests/integration/ -v

# End-to-end flows
pytest tests/e2e/ -v
```

Run live vertical slice verification (Phase 1):
```powershell
$env:PYTHONPATH="."
python scripts/verify_live.py
```

Run Phase 2 capability verification (Memory, MCP, Docker Sandbox, Event Scheduler):
```powershell
$env:PYTHONPATH="."
python scripts/verify_phase2.py
```

---

## API Usage Examples (cURL)

### 1. Direct Chat (Automatic Tool Execution)
Request the agent to read a file inside the workspace:
```bash
curl -X POST http://localhost:8000/v1/chat \
  -H "Content-Type: application/json" \
  -d '{"session_id": "session-1", "message": "Read notes.txt"}'
```
Response:
```json
{
  "run_id": "8f39575e-...",
  "session_id": "session-1",
  "response": "Based on the tool output: ...",
  "status": "completed",
  "approval_id": null
}
```

### 2. High-Risk Action (Suspension for Approval)
Request the agent to write a file to the workspace:
```bash
curl -X POST http://localhost:8000/v1/chat \
  -H "Content-Type: application/json" \
  -d '{"session_id": "session-1", "message": "Write Hello World to hello.txt"}'
```
Response (Agent halts execution and checkpoints state):
```json
{
  "run_id": "ef3b5bb3-...",
  "session_id": "session-1",
  "response": "Action requires human approval before execution.",
  "status": "waiting_for_approval",
  "approval_id": "3ec064f4-..."
}
```

### 3. Inspect Pending Approvals
```bash
curl -X GET http://localhost:8000/v1/approvals/pending
```

### 4. Approve, Reject, or Edit and Resume Execution
Resumes the suspended LangGraph execution from the exact SQLite checkpoint via `POST /v1/approvals/{approval_id}/decision`:

**Approve:**
```bash
curl -X POST http://localhost:8000/v1/approvals/3ec064f4-.../decision \
  -H "Content-Type: application/json" \
  -d '{"decision": "approved", "decision_notes": "Approved by developer"}'
```

**Reject:**
```bash
curl -X POST http://localhost:8000/v1/approvals/3ec064f4-.../decision \
  -H "Content-Type: application/json" \
  -d '{"decision": "rejected", "decision_notes": "Denied by user"}'
```

**Edit Input:**
```bash
curl -X POST http://localhost:8000/v1/approvals/3ec064f4-.../decision \
  -H "Content-Type: application/json" \
  -d '{"decision": "edited", "edited_input": {"path": "hello.txt", "content": "Edited Hello World"}}'
```

Response:
```json
{
  "approval_id": "3ec064f4-...",
  "status": "approved",
  "run_id": "ef3b5bb3-...",
  "execution_status": "completed",
  "final_response": "Based on the tool output: Successfully wrote 11 characters to hello.txt."
}
```

### 5. Inspect Complete Audit Trace for a Run
```bash
curl -X GET http://localhost:8000/v1/runs/ef3b5bb3-...
```

---

## Technical Details

### Model Routing & `RoutingContext`
All model invocations pass through `ModelRouter.route(ModelRequest)`. Each request carries an explicit, typed `RoutingContext` (`app.models.base.RoutingContext`):
- `task_type`: Optional category or classification of task being routed (`str | None`).
- `complexity`: Problem complexity rating (`"simple" | "medium" | "complex" | None`).
- `privacy_requirement`: Privacy constraint (`"public" | "internal" | "confidential" | None`).
- `latency_preference`: Latency sensitivity (`"low" | "normal" | None`).
- `cost_preference`: Cost budget preference (`"low" | "normal" | "high_quality" | None`).
- `required_capabilities`: List of required tool capabilities (`List[str]`, default `[]`).


### Checkpoint Security (`LANGGRAPH_STRICT_MSGPACK`)
Kuractus enforces `LANGGRAPH_STRICT_MSGPACK=true` in `app/core/settings.py`. This restricts LangGraph msgpack deserialization strictly to `SAFE_MSGPACK_TYPES`, preventing remote code execution via untrusted callables stored in checkpoint databases.

### Phase 2 Platform Capabilities
1. **Production Long-Term Memory & Vector Persistence:**
   - Multi-tier memory synthesis: Working, Episodic, Semantic, Profile, Project.
   - Dialect-aware vector store: PostgreSQL uses `pgvector` (cosine distance `<=>` with an HNSW index); Windows Desktop stores embeddings as SQLite JSON arrays and ranks exact cosine similarity in Python.
   - Provider-neutral embeddings (`MockEmbeddingProvider`, `OpenAIEmbeddingProvider`, `EmbeddingRouter`).
   - Conservative candidate extraction pipeline with strict fact superseding and audit lineage (`is_active`, `supersedes_id`, `superseded_by_id`).

2. **Model Context Protocol (MCP) Tool Bus:**
   - Official Python MCP SDK v2 (`mcp>=2.0.0`) integration supporting stdio, SSE, and Streamable HTTP; tools are discovered via `tools/list` and dispatched via `tools/call`.
   - Capability mappings are explicit; undiscovered provider tools do not satisfy specialist capability requests.
   - Kuractus applies a conservative risk policy to external MCP tools, validates inputs against JSON schema, and still applies per-tool permissions and approvals. Read-only and auto-approval behavior must be explicitly configured.
   - See the [optional code graph provider guide](docs/capabilities/code-graph-providers.md) for setup boundaries and candidate notes.
   - Server-level crash and fault isolation: external server failures produce structured error results without crashing the orchestrator.

3. **Isolated Docker Execution Sandbox:**
   - Ephemeral container sandbox (`sandbox_shell_execute`, `sandbox_python_execute`).
   - Hardened security defaults: non-root (`user: "1000:1000"`), read-only rootfs (`read_only=True`), network disabled (`network_mode="none"`), memory quota (512MB), CPU quota (1.0 core), PID limit (64), workspace mount only.
   - Governed by human-in-the-loop approval (`RiskLevel.HIGH`).

4. **Event Infrastructure & Persistent Scheduler:**
   - Transactional Event Outbox (`events` table) with structured `AURAEvent` taxonomy (`timer.fired`, `cron.tick`, `webhook.received`).
   - Persistent Scheduler (`scheduled_jobs` table) supporting durable one-shot timers and recurring schedules that survive system restarts.
   - `EventToAgentBridge`: Deterministic triggering bridge connecting scheduled events to Personal Orchestrator runs.

---

## Architecture Decision Records (ADRs)
- [Current Runtime Architecture](docs/architecture/current-runtime.md)
- [Rich responses, artifacts, and Web Search](docs/rich-responses-and-web-search.md)
- [Phase 0/1 System Architecture Baseline](docs/architecture/system.md)
- [ADR-001: LangGraph Orchestration Runtime](docs/architecture/adr/ADR-001-langgraph-orchestration.md)
- [ADR-002: PostgreSQL + pgvector for Long-Term Memory](docs/architecture/adr/ADR-002-postgresql-pgvector-memory.md)
- [ADR-003: Provider-Neutral Model Interface](docs/architecture/adr/ADR-003-provider-neutral-model-interface.md)
- [ADR-004: Capability-Based Tool Permissions](docs/architecture/adr/ADR-004-capability-tool-permissions.md)
- [ADR-005: Workspace Sandbox Isolation](docs/architecture/adr/ADR-005-isolated-execution-sandbox.md)
- [ADR-006: LangGraph Durable Interruption & Checkpointing](docs/architecture/adr/ADR-006-langgraph-interrupt-checkpointing.md)
- [ADR-007: pgvector Vector Persistence and Embedding Abstraction](docs/architecture/adr/ADR-007-pgvector-and-embedding-abstraction.md)
