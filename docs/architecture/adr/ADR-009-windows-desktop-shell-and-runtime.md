# ADR-009: Windows Desktop Shell and Managed Runtime

## Status

Accepted

## Context

Kuractus's production UI is React/Vite and its local full-featured data layer uses
PostgreSQL with pgvector, LangGraph checkpoints, workspace files, and the
existing Docker sandbox runtime. A desktop release must run outside the source
checkout, keep data durable, preserve the sandbox boundary, and expose native
Windows behavior without creating another orchestrator.

Two shell options were considered:

- **Tauri 2:** embeds the installed Windows WebView2 runtime, calls a small set
  of Rust commands, and supports per-window/plugin capabilities.
- **Electron:** bundles Chromium and Node.js and offers a mature desktop API,
  but its renderer-to-main-process bridge must be maintained as a separate
  privileged IPC surface.

Two backend packaging options were considered:

- **Full Compose runtime:** package a Compose definition for the API,
  PostgreSQL, and workspace/checkpoint storage. The API container would need
  Docker daemon access to keep Kuractus's current sandbox execution available.
- **Packaged Python sidecar:** ship the existing FastAPI/LangGraph runtime as
  a Windows executable and manage PostgreSQL/pgvector through a small Compose
  project. The API runs as the desktop user's child process and uses the
  existing Docker SDK sandbox implementation directly.

## Decision

Use **Tauri 2 + the existing React/Vite frontend**. Use narrowly scoped Rust
commands for runtime lifecycle, OS settings, and file access; do not register a
frontend shell/process plugin or expose arbitrary command execution.

Package the existing API as a Windows sidecar with a local SQLite application
database and a separate SQLite LangGraph checkpoint database. Keep
PostgreSQL/pgvector available for server deployments and integration tests, but
do not make it part of the normal desktop lifecycle. Docker is optional and is
used by desktop only for isolated code execution and an explicit one-time
read-only import from the retained legacy `aura_desktop_postgres_data` volume.
The legacy volume is never a restore target and is never deleted by Kuractus.

One Rust runtime manager owns the sidecar lifecycle. It prepares the existing
AppData paths, applies Alembic to SQLite, retains a pre-migration snapshot when
the schema changes, starts the loopback API and waits for `/ready`. SQLite uses
WAL, foreign-key enforcement and a bounded busy timeout. The SQLite semantic
store keeps embeddings as JSON arrays and uses exact cosine ranking in Python;
the existing pgvector implementation remains available outside Desktop. Legacy
import is isolated from normal startup: it checks the source table counts and
foreign-key integrity, produces a report and refuses to replace an existing
SQLite file.

## Consequences

### Positive

- Existing React product surfaces remain the same in browser and desktop.
- Existing React product surfaces, Context Engineering and checkpointing remain
  authoritative across desktop and browser builds.
- Desktop runs without Docker or PostgreSQL; server deployments retain the
  PostgreSQL/pgvector option.
- The API is never published beyond loopback, and its Docker SDK access is not
  granted through a container socket mount.
- The native process layer exposes named operations instead of shell strings.
- Desktop SQLite databases, workspace files and selected local settings use a
  versioned, checksummed backup; Windows credentials remain in Credential
  Manager and are excluded.

### Trade-offs and limits

- Docker Desktop is required only for isolated sandbox execution and the explicit
  legacy database import.
- The packaged Python sidecar and Tauri shell increase installer size.
- The API sidecar runs with the user's Windows account and may access the
  configured Docker daemon for the existing restricted sandbox runtime.
- Windows Credential Manager protects secrets at rest. Existing credential
  target names remain stable for compatibility.
- Automatic updates and code signing are deferred until a signing/release
  process is established.

## Alternatives rejected

- **Electron:** capable but adds a bundled Chromium/Node runtime and a broader
  renderer IPC security surface without a feature Kuractus needs over Tauri.
- **API inside Compose with a mounted Docker socket:** would give the API
  container daemon-level control and weaken the boundary between the runtime
  and sandbox execution.
- **PostgreSQL required for desktop:** rejected because it forces Docker on
  ordinary desktop use. PostgreSQL remains available for deployments that need
  its client/server concurrency and indexed vector search.
