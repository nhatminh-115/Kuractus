# Kuractus Desktop for Windows

Kuractus Desktop packages the existing React/Vite workspace in a Tauri 2
application. The Rust host supervises the native FastAPI/LangGraph sidecar and
exposes narrow OS operations; it does not move backend or database work into
the renderer.

## Runtime and storage

- The Python sidecar and React UI run locally under the current Windows user.
- The application database is SQLite at
  `%LOCALAPPDATA%\Kuractus\kuractus.sqlite3`.
- LangGraph checkpoints remain in their separate SQLite database at
  `%LOCALAPPDATA%\Kuractus\checkpoints\aura_checkpoints.db`.
- Workspace files remain in `%LOCALAPPDATA%\Kuractus\workspace`.
- Preferences and connected-folder references are stored under `%APPDATA%\Kuractus`.
- The first launch copies and verifies AURA data into the Kuractus folders.
  Original AURA files remain in place, and conflicts stop migration without
  overwriting either copy.
- SQLite uses Alembic migrations, WAL, foreign-key enforcement and a 5 second
  busy timeout. A pre-migration SQLite backup is retained when the schema must
  change.
- SQLite stores embeddings as JSON arrays and performs exact cosine similarity
  scans in Python. This needs no native vector extension and keeps the same
  embedding dimensions, model filters and scope checks. Retrieval cost grows
  linearly with the number of eligible memories; larger server deployments may
  use PostgreSQL/pgvector instead.
- Windows CI runs `desktop/benchmark_sqlite_semantic_memory.py` against isolated
  1,000- and 5,000-memory datasets with 1,536-dimensional dense vectors. It
  records all-project and single-project median search times without imposing a
  machine-specific latency threshold; exact measurements appear in the Windows
  Desktop workflow log.

Docker Desktop is optional. Kuractus starts and operates without Docker or
PostgreSQL. Docker is used only by isolated code-execution tools; when it is
unavailable, those tools fail closed and are reported unavailable. Code is
never run directly on the Windows host as a fallback.

PostgreSQL and pgvector remain supported for browser/server deployments and
integration tests. They are not part of the normal desktop lifecycle.

## Existing PostgreSQL installations

When an existing AURA data directory or legacy PostgreSQL volume is found
without the new SQLite database, desktop startup pauses instead of creating an
empty database, and Preferences offers an explicit import action. An
initialization marker lets a failed first Alembic migration retry safely
without mistaking its own empty directories for legacy user data. The runtime
offers a one-time import using the existing `aura_desktop_postgres_data` volume.
The import reads the source in a repeatable read-only transaction, copies all
application tables to a staged SQLite database, checks per-table row counts and
foreign keys, writes a migration report, and publishes the file only if the
SQLite target does not already exist. Workspace files and checkpoints remain
in place. The original Docker volume and existing Credential Manager entries
are preserved. Docker is needed only for this explicit import.

An existing version 1 PostgreSQL backup can be validated, but this desktop
version does not restore it over the legacy database. Use the one-time live
database import path; the original volume is never used as a restore target.

## Backup and versioning

The `.aurabackup` archive uses backup format version 2. It includes online
SQLite snapshots of the application and checkpoint databases, workspace files,
desktop preferences and connected-folder references, with SHA-256 checksums.
Restore validates checksums, database integrity, foreign keys, application
compatibility and Alembic ancestry before staging. It creates a pre-restore
backup and rolls back file swaps if an operation fails. Windows Credential
Manager secrets and external folder contents are excluded.

These version numbers are separate:

- **Application version:** Kuractus Desktop `0.4.0`.
- **Database schema version:** Alembic revision in `alembic_version`.
- **Backup format version:** `backup_format_version` in the archive manifest.

## DeepSeek and Tavily

- Open **Preferences > AI Provider**, select **DeepSeek**, and enter your DeepSeek API key. **Connect and discover models** reads the account's available models from `https://api.deepseek.com/models`. Kuractus prefers `deepseek-flash` by default and lists `deepseek-v4-pro` when the API reports it.
- DeepSeek **Instant** disables thinking. **Low**, **Medium / High**, and **Max** send the corresponding DeepSeek efforts `low`, `high`, and `max`. Private reasoning for interrupted tool exchanges stays in the run checkpoint so it can be replayed to DeepSeek when the run resumes. The conversation, audit trace, and generated artifacts expose only the normal result.
- Open **Preferences > Desktop Settings > Web Search** to enter a Tavily API key and enable public web search. Save, then use **Test Connection** to send a small fixed public query and see the result count. Saving changes that affect a running sidecar restarts it. Turning search off keeps the key for later. **Remove Key** removes it from Windows Credential Manager and turns search off. Backups carry the enable preference without the key.
- Enabling Tavily preserves public-context and approval requirements. Local-only runs and runs with private context cannot use external search. This setting is separate from scholarly research.
- On a standalone backend use `MODEL_PROVIDER=deepseek` with `DEEPSEEK_API_KEY`. Optional `DEEPSEEK_BASE_URL` and `DEEPSEEK_MODEL_NAME` override the defaults. For server-side Tavily use the existing `WEB_SEARCH_PROVIDER=tavily` and `TAVILY_API_KEY` environment settings.


## Build

See [Conversation recovery and context](../docs/conversation-recovery.md) for
manual compaction, independent branches and the provider diagnostics in the
Execution Inspector.

Windows CI builds the frozen Python sidecar and unsigned per-user NSIS
installer. A local Windows build requires Python 3.12, Node 24, Rust stable,
WebView2 and Visual Studio C++ Build Tools; Docker is not required to build or
run the desktop application. See [`docs/windows-desktop.md`](../docs/windows-desktop.md)
for the exact packaging commands and runtime behavior.

The app and local data are under `%LOCALAPPDATA%\Kuractus`; roaming settings
are under `%APPDATA%\Kuractus`. The Tauri
bundle identifier, Credential Manager service and legacy Docker project and
volume remain compatibility identifiers. Stopping or uninstalling the app
does not remove those data stores.
