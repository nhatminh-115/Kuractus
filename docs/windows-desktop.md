# Kuractus Desktop for Windows

## Runtime design

Kuractus Desktop is a Tauri 2 application that hosts the existing React/Vite
workspace and starts the existing FastAPI/LangGraph application as a packaged
Windows sidecar. Rust owns process lifecycle, OS integration, and narrow
filesystem commands. The renderer cannot run shell commands.

The desktop backend uses an application SQLite database and a separate SQLite
LangGraph checkpoint store. SQLite runs with WAL, foreign keys and a busy
timeout; Alembic owns schema changes. Semantic embeddings are stored as JSON
arrays and searched with exact cosine similarity in Python. The desktop never
starts or connects to PostgreSQL during ordinary startup, chat, backup, or
restore. The host makes a read-only Docker capability probe to report sandbox
availability; starting, connecting to, or requiring Docker is not part of the
ordinary runtime. Browser/server deployments and integration tests may continue
to use PostgreSQL with pgvector.

Docker is optional and is used only by the isolated code-execution sandbox. If
it is unavailable, sandbox tools fail closed; Kuractus never executes user code
directly on Windows. The one-time legacy database import is the only other
desktop operation that uses Docker.

The packaged API binds to `127.0.0.1:17890`. The old `aura_desktop_postgres_data`
volume remains available for migration and is never deleted. During an explicit
legacy import, Kuractus reads the database in a read-only transaction, checks
table row counts and foreign keys, writes a migration report, and publishes a
new SQLite database only when the target file does not already exist. Existing
workspace and checkpoint files are left in place.

The packaged frontend sends API requests to `http://127.0.0.1:17890` by
default. Browser builds keep relative `/v1` requests and use the Vite development
proxy. `VITE_AURA_API_BASE_URL` can override the API base URL in either mode.

The shell supervises the API process with a Windows job object configured to
terminate the sidecar if Kuractus exits unexpectedly. Runtime status checks the
child process and `/ready`; a lost API is `error`, while a live API with an
unavailable database/checkpointer is `degraded`. Startup detects API port
conflicts before starting the sidecar and reports SQLite migration failures
without clearing or replacing the database.

## Model and workspace defaults

A fresh desktop install starts with no model provider selected and no model ID
assumed. AI runs report that a provider must be configured instead of returning
deterministic mock text. The offline Mock provider remains available as an
explicit demo choice. Local Ollama and LM Studio models are discovered from the
desktop runtime and can be selected in Routing Studio; cloud-compatible
endpoints require the exact endpoint URL and model ID to be entered in desktop
settings.

Bundled demo projects, chats, notes, automations, and library files remain part
of the browser prototype only. Desktop startup filters those fixtures from its
initial state and from any older browser storage, while retaining imported and
live records.

## Build and install

Requirements: Windows 11 x64, WebView2 Runtime, Python 3.12, Node 24, Rust
stable, and the Visual Studio C++ Build Tools workload. Docker Desktop is
optional at runtime and is not required to build the installer.

From the repository root in PowerShell:

```powershell
npm ci --prefix web
python -m pip install -r desktop/requirements-sidecar.txt
python desktop/scripts/make_icon.py
./desktop/scripts/build_sidecar.ps1
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml -- --check
cargo test --manifest-path desktop/src-tauri/Cargo.toml
Push-Location desktop/src-tauri
..\..\web\node_modules\.bin\tauri.cmd build --bundles nsis
Pop-Location
```

The per-user NSIS package installs the app under `%LOCALAPPDATA%\Kuractus` and
uses Kuractus for its executable, Start Menu/Search shortcuts, and Installed
Apps entry. Existing data stays under the established `%LOCALAPPDATA%\AURA` and
`%APPDATA%\AURA` paths. The bundle identifier, Compose project, and volume
identifiers remain unchanged for compatibility. The installer checks for both
the previous AURA executable and the Kuractus executable and exits without
terminating either process. The icon generator derives the native Windows icon
from `desktop/src-tauri/icons/kuractus-icon.png`.

The reproducible CI job builds an unsigned per-user NSIS installer and writes a
SHA-256 checksum alongside it. Installers are workflow artifacts, not public
releases. The app is not code-signed and has no automatic updater; Windows may
show the standard unsigned-app warning. Builds do not need a provider API key.

## Data, files, and credentials

- Application database: `%LOCALAPPDATA%\AURA\kuractus.sqlite3`.
- LangGraph checkpoints: `%LOCALAPPDATA%\AURA\checkpoints\aura_checkpoints.db`.
- Legacy PostgreSQL volume, preserved for explicit import:
  `aura_desktop_postgres_data`.
- App installation: `%LOCALAPPDATA%\Kuractus`.
- Workspace: `%LOCALAPPDATA%\AURA\workspace`.
- Preferences and connected-folder references:
  `%APPDATA%\AURA` (with Tauri's app-config directory as fallback).
- API token, legacy Postgres password, and optional provider key: Windows Credential
  Manager. The backup archive excludes these credentials.

The desktop shell shares one in-memory API token between the renderer and the
sidecar. First-launch token creation is serialized so concurrent startup paths
cannot give the renderer and API different credentials.

Folder connections store an opaque ID and selected root path. Indexing reads
file metadata only. File bytes are read only after opening a selected result or
dropping a file on the Kuractus window. Dropped files are limited to five files,
25 MB per file, 40 MB total, and reject symlinks/junctions. The UI does not
receive native absolute paths from drag-and-drop. Imported content is stored
locally in the current browser storage path; metadata references can sync to
the workspace graph when the API is available. Connected folders are never
bulk copied or uploaded.

## Runtime operation and recovery

The tray menu can show the main window, start the runtime, open runtime
settings, or quit. Closing to tray is enabled by default. Start with Windows is
disabled until the user opts in. Notifications are also opt-in and use generic
text without prompts, file names, or model responses.
The global shortcut is managed when its selected value changes; saving unrelated
preferences does not register the same shortcut a second time.

The desktop panel reports API readiness and whether the optional Docker sandbox
is available. If the API exits while the window remains open, health checks
show the exit code and offer restart. If Kuractus exits, the Windows job object
closes the API child.

Backup format version 2 creates a `.aurabackup` archive with consistent online
snapshots of both SQLite databases, workspace files, preferences and folder
references. The manifest records application version `0.2.0`, Alembic schema
revision and backup format version separately, and includes SHA-256 hashes.
Restore validates and stages the payload, makes a pre-restore safety backup,
then swaps local data with rollback on failure. Credentials and connected
external-folder contents are excluded. Legacy format 1 PostgreSQL archives can
be verified but are not restored over the legacy volume.

Uninstalling the app removes the installed application files only; it does not
remove the legacy Docker volume, AppData, checkpoints, workspace, or backup
archives.

## Verification record

Windows Desktop verification is CI-first and must not control a developer's
primary desktop. Use the read-only host snapshot and the D1–D7 status matrix in
[`windows-desktop-testing.md`](windows-desktop-testing.md). Tray, native
notification, drag-and-drop, restore, uninstall, and first-launch UI scenarios
that need visible interaction are deferred until an isolated Windows VM or test
session is available.

Windows CI runs frontend tests/build and desktop API/backup tests. The frozen
sidecar self-test checks SQLite migrations, semantic retrieval, and checkpoint
reopen behavior in a temporary directory. CI also records semantic retrieval
timings for isolated 1,000- and 5,000-memory fixtures, then runs Rust
format/tests and NSIS packaging on the exact PR head. CI proves
the code and package checks only; it does not by itself prove installed runtime
health or the isolated Windows behaviors listed above.
