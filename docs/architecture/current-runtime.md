# Kuractus Current Runtime Architecture

This document describes the implementation in the current repository. The
[Phase 0/1 system specification](system.md) remains useful as a historical
baseline, but it is not a complete description of the current product.

## Product shape

Kuractus is a personal workspace with a root orchestrator, durable runs, memory,
model routing, capability-scoped tools, and approval-gated execution. The web
workspace has permanent Home, Library, Notes, Study, Automations, and Projects
surfaces. A project is one reusable tab with Overview, Chat, Board, Split, and
Files views. Chat and Board are views over shared project conversation objects.
User-created projects can be archived and restored. Archiving hides them from
default project navigation while retaining their project record, conversations,
files, notes, routing assignment, and history; it does not delete data or stop
scheduled automations.

## Request and execution path

```text
React/Vite workspace
    → FastAPI /v1 API
    → session/project and routing resolution
    → LangGraph root orchestrator
    → context loading and compilation
    → provider-neutral model router
    → scoped Kuractus tools or a controlled specialist child run
    → capability permission and approval checks
    → execution, trace events, and persisted workspace objects
```

Home and Chat send the prompt, selected model and reasoning, and per-turn
execution constraints. The API creates or loads the session, resolves project
scope and the routing profile, and persists the effective controls before
invoking the graph. API clients opt in with `execution_constraints: {}`
or set `local_only`, `no_files`, `no_code_changes`, or `approval_required`.
Earlier API clients and checkpoints continue to accept the legacy contract.

```mermaid
flowchart LR
    Input[Prompt and run limits] --> Context[Compile scoped context and privacy]
    Context --> Root[Root model and skill metadata]
    Root -->|Direct answer| Store[Persist outcome]
    Root -->|Prepare task or request tool| Guard[Validate scope, schema and permission]
    Guard -->|Approval required| Approval[Durable approval]
    Guard -->|Allowed| Tool[Load skill or execute scoped tool]
    Approval --> Tool
    Tool --> Observe[Record observation and plan progress]
    Observe --> Root
    Root -->|Final answer after checks| Store
```

Simple requests can finish in one model call. The root initially sees skill
metadata and a task preparation tool. Preparation loads selected coding,
research, or writing instructions and resolves tool schemas using the
capability registry. Dependent work uses an ordered plan in the checkpoint.
A tool-backed step requires a successful observation from the run before it
can be recorded as verified. A run with pending or blocked steps is reported
as incomplete. Coding and research specialists remain available for complex
work. They inherit their parent run's limits and cannot delegate further.

## Persistence boundaries

| State | Implementation |
| --- | --- |
| Sessions, messages, runs, approvals, routing profiles, traces, and workspace graph | SQLAlchemy database selected by `DATABASE_URL`; Windows Desktop uses `%LOCALAPPDATA%\Kuractus\kuractus.sqlite3`, while server deployments may use PostgreSQL. |
| LangGraph execution checkpoints | `AsyncSqliteSaver` at `CHECKPOINT_DB_PATH`, separate from the SQLAlchemy database. Windows Desktop uses `%LOCALAPPDATA%\Kuractus\checkpoints\aura_checkpoints.db`; server deployments configure their own persistent path. |
| Board layout | Project workspace layout with revision checks; layout is user state rather than graph knowledge. |
| User-created projects | Workspace project directory in the SQLAlchemy database; built-in sample projects remain clearly client-side demo data. |
| Connected folders and imported files | Connected-folder indexes store metadata. Desktop stores imported bytes under its app-owned Library directory. Browser imports use IndexedDB. Library references and privacy classifications are stored as workspace objects. |
| Provider inventory | In-memory capability registry populated by native tool registration and MCP discovery. |

Windows Desktop configures SQLite foreign keys, WAL journaling and a 5 second
busy timeout. Its app schema is managed by Alembic; API startup checks the
migration table and never creates a production schema with `metadata.create_all`.
Before a schema upgrade, the sidecar writes an online pre-migration database
snapshot. Semantic memory uses SQLite JSON embeddings and exact Python cosine
ranking with the same model, dimension, provenance and scope filters as the
PostgreSQL/pgvector implementation. The linear scan is intended for personal
workspace sizes; PostgreSQL/pgvector remains available for larger server stores.
Windows CI measures the production SQLite store with isolated 1,000- and
5,000-memory datasets using 384-dimensional dense vectors. It records
all-project and one-project median lookup latency in the workflow log; those
measurements describe that CI machine rather than a universal performance
guarantee.

Strict LangGraph MessagePack deserialization is enabled by
`LANGGRAPH_STRICT_MSGPACK`. The app database and checkpoint database are
separate persistent stores, so a recoverable desktop backup captures both via
SQLite's online backup API. Desktop backup format version 3 records the
application version, Alembic schema revision and backup format version
separately. It includes workspace files, imported Library blobs, preferences
and MCP configuration. Restore checks SHA-256 hashes and database integrity,
then stages data and writes a pre-restore backup. MCP configuration is restored
for local review before activation.

The desktop packaging architecture is distinct from its data architecture:
Tauri supervises one native Python sidecar; the desktop deployment stores
application and checkpoint data in local SQLite; Docker is only an optional
isolated sandbox. PostgreSQL remains a supported server deployment choice.
Neither the runtime process lifecycle nor the normal desktop database is
containerized.

Local evidence of an older Desktop installation or a missing initialized
database is checked before an empty SQLite file is created. The explicit
legacy importer reads the old database under a repeatable
read-only transaction, copies modeled tables into a staged SQLite database,
verifies each row count and SQLite foreign keys, and publishes the target only
if it does not exist. It writes a migration report and leaves the original
`aura_desktop_postgres_data` volume, existing workspace/checkpoint files,
Credential Manager entries and config paths in place. The importer is isolated
from regular startup; normal Kuractus use does not need Docker or PostgreSQL.

Outbox workers renew processing leases while handlers run and reclaim leases
left by crashed workers. Proactive event runs use deterministic run IDs; a
retry resumes a persisted LangGraph checkpoint, or starts the run if the
process stopped before the first checkpoint. Completed and approval-paused
runs are not invoked again by duplicate event delivery. Manual, webhook, and
retry triggers acquire a shared atomic short lease before enqueueing, so
single-run admission also holds with the local SQLite database where row-level
`FOR UPDATE` locks are not available.
Live chat clients send a stable `client_turn_id`. A partial unique index binds
that ID to one run per session; matching retries return the saved run state and
never invoke the graph again, while reusing the ID for a different request is
rejected. Clients that omit the ID retain the legacy non-idempotent request
behavior.
The live-chat Stop action persists a cancellation request against that same
session/turn key. The root and specialist runtimes check it before model calls,
before each tool, and after an already-started tool returns. This is
cooperative cancellation: it cannot interrupt an in-flight provider/tool call
or undo a side effect that already completed. The run then persists a cancelled
terminal status and trace. Session execution-state hydration returns the active
turn key so the Stop action remains available after the UI reloads.
Legacy chat callers may omit `client_turn_id` and remain non-idempotent. New
chat runs persist their execution source with the root record, so recovery can
also find an old-style chat request interrupted before its executor-start
marker was written. A two-minute grace period leaves newly created runs alone
while their request handler is starting. Event runs remain eligible for
recovery only after their executor-start marker is persisted, so an event that
crashes before execution remains available for outbox retry. Event roots retain
their source event ID; if that event exhausts its outbox retries before graph
execution starts, recovery closes the stale root after the same grace period.
When a retry finds a pre-existing event run created before event provenance was
stored, the bridge backfills the source event ID before compiling the graph,
preserving the saved routing snapshot so a later dead-letter can still recover
that run.
Provider failures raised by event handlers are logged and stored with the
generic `Model provider request failed.` message; the raw provider response and
traceback are omitted. Non-provider handler failures keep their existing
diagnostics.
The chat handler refreshes the run status under its execution lock before
invoking the graph, so a delayed request cannot execute after recovery has
already closed that run.
Automation history can also request cooperative cancellation after an outbox
worker claims the event and creates its active run. A claimed event whose run is
still starting returns a retryable conflict; once active, the run records the
same cancellation marker and stops at the next runtime boundary. The UI states
that an in-flight model or tool operation may finish before Kuractus observes it.
Approval and routing-confirmation decisions serialize graph resumes by run. On
PostgreSQL, a session advisory lock stays held across graph commits and prevents
another API worker from resuming the same run concurrently. SQLite uses a
process lock and therefore assumes one API process for local deployments.

## Routing and model calls

Routing profiles can be assigned at system/default, project, or session scope;
message-level and temporary thread overrides are resolved by the routing
layer. The resolved profile, version, scope, privacy, fallback, selected model,
and reasoning decision are persisted with runs and routing events. A model
request receives the tool definitions available to its current runtime scope,
and model selection filters on tool support when those definitions are present.

Provider metadata distinguishes supported, unsupported, and unknown
capabilities. Autonomous tool turns require verified function calling. The
model catalog advertises reasoning controls where the selected adapter encodes
them in its request. The Inspector records the applied effort returned by that
adapter. Images can provide local OCR text context. The current model request
contract carries text and tool messages.

Windows Desktop ships local multilingual E5. SQLite retrieval filters by
embedding model identity and dimension before ranking. The versioned identity
distinguishes the ONNX assets and pooling procedure from older vectors.
Reindexing rewrites active legacy passages in bounded batches and leaves the
original vector in place if the replacement cannot be generated.

For local runtime probes, the explicit model capability probe reports
`supported` only after observing a tool call. A successful response without a
tool call, transport failures, and HTTP errors remain `unknown`, since they do
not establish lack of model capability. Cloud and mock entries use their
registered provider capability without invoking a model. Probe details use safe
summaries and never echo provider error bodies or transport exception text.

Routing profile edits use the profile version as a compare-and-swap token.
Concurrent stale saves return a structured conflict and cannot overwrite the
newer profile.

Live research search combines Semantic Scholar and arXiv, then uses Crossref as
a final metadata-only fallback when fewer than the requested number of sources
were returned. Live search queries are sent to these providers unless the run
is classified `confidential` or `local_only`, in which case Kuractus blocks
external provider search before sending the query. Desktop starts with
offline workspace research. The deterministic corpus is available for test
and demo runs. Crossref results include
bibliographic metadata only; Kuractus does not request Crossref abstracts or full
text. A failure from one provider does not discard sources returned by the
others. When no provider completes the search, the tool reports a structured
provider error instead of claiming that the query returned no matches; a
successful search with zero matches remains a normal empty result.

## Capability and execution boundaries

Specialists request abstract capabilities. The capability registry maps those
requests to canonical Kuractus tool names only when a provider explicitly declares
the mapping. Required capabilities fail closed. Optional capabilities are
added only when an enabled provider currently supplies matching tools and do
not block the specialist when unavailable.
Pending approval reads use stable bounded pages (10 by default, 25 maximum)
because approval records can carry sizeable tool inputs.

MCP configuration is loaded from `MCP_CONFIG_PATH`. Kuractus discovers tools,
applies its local MCP risk policy, validates arguments against the advertised
JSON schema, and then dispatches calls through the configured server. Provider
metadata is descriptive; Kuractus's scoped tool registry, permission policy, and
approval service govern invocation. External code graph providers remain
optional and user-installed; see the [provider guide](../capabilities/code-graph-providers.md).

Coding shell and Python execution use the sandbox runtime. Its default Docker
profile uses a non-root user, read-only root filesystem, disabled network,
resource limits, and an approval-gated high-risk tool policy. Workspace file
tools remain confined to `AURA_WORKSPACE_ROOT`. New workspace roots use
owner-only POSIX permissions; Docker execution matches the workspace owner
where possible and does not broaden permissions on an existing directory.

## Workspace graph and context

Workspace objects and edges provide a shared substrate for conversation turns,
manual notes, context bridges, context sets, branches, and operational
provenance. Semantic relationships may cycle; context-flow edges are validated
to remain acyclic. Board layout is stored separately from object relationships.
Project, personal note, Library, Study, and Automation collection reads use
bounded keyset pages; the API returns arrays with an `X-Next-Cursor` response
header. Composite indexes match the filters and cursor ordering for workspace
graphs and collections, session messages, memories, pending approvals, routing
confirmations, run traces, project execution history, automation listings, and
automation history. Notes, Library references, and automations load older pages
on demand; aggregate counts come from lightweight summary endpoints instead of
the pages currently held in the browser. Automation run history is also
cursor-paged, with older runs loaded on demand.
Library search runs against persisted reference metadata and keeps the same
cursor pagination, so matches are not limited to the references already loaded
in the browser. It searches names, collection, detail, and tags; local file
contents remain outside the index. Project Files applies the same search within
references linked to the current project and keeps paging within that scope.
The top-bar Search overlay queries persisted workspace objects and, at personal
scope, browser-local connected-folder indexes. Folder matches expose indexed
names and paths only; opening one reads the file after the user's explicit
action. It shows returned excerpts and opens the selected saved object. It does
not generate an AI answer or invent source cards; model-backed question
answering remains in a live chat.
Saved automations can update their name, description, instruction, and interval
without changing project scope or the stable session used for their history.
Already queued events keep their original instruction payload; the next
scheduled event uses the updated settings.
Library reference edits and removals compare the saved workspace-object
revision, so a stale project-link action cannot overwrite newer metadata or
remove a reference changed by another view.
Automations can be archived to stop future schedules while preserving run
history; restore returns them as paused routines.
Saved automations can also be duplicated into a paused routine with its own
session and run history, so copying a schedule never copies execution history
or starts a second schedule unexpectedly.
Queued Automation runs can be cancelled atomically while their outbox event is
pending and unclaimed. A running Automation accepts a persisted cooperative
cancellation request that the runtime observes at a safe execution boundary.
An in-flight model or tool operation may finish before Kuractus observes the
request; if the dispatcher has claimed the event but has not created its run
yet, the API asks the caller to refresh and retry.
Automations may also accept bearer-authenticated webhook signals. A newly enabled trigger
returns a random bearer secret once and stores only its SHA-256 digest. Send
`Authorization: Bearer <secret>` and a unique `X-Aura-Event-Id`; duplicate
deliveries return the original queued event. The request body is deliberately
ignored and never enters the run prompt or event record. Webhook signals use
the same durable outbox, approval flow, and local-only routing policy as other
Automation runs. Paused or archived automations reject new webhook runs.
Automation run summaries preserve whether each event came from a schedule, a
manual run, a webhook, or a retry. Failed and dead-lettered executions can be
retried as a fresh event using the Automation's current saved instruction; the
new history record links back to the prior event, and webhook request bodies
are never replayed. See the [webhook setup and delivery contract](../automations-webhooks.md).

The Library's Research collection includes a read-only Research Radar for saved
project graphs. It requests bounded graph pages filtered to research sources,
evidence, claims, and provenance edges, so unrelated conversation objects do
not consume its pages. It does not infer new
relationships or modify research artifacts. Each artifact can open at its saved
object in the project Board. Verified claims can start a Study session through
the existing Study API; qualified or unsupported claims cannot. Study history
keeps a link back to the source claim's project Board. Learning cards persist
their review count and next review date with the workspace object. A review
rating schedules the next review after 1, 3, or 7 days; changing a card's
question or answer resets that schedule. Study's keyset-paged review queue
shows unreviewed cards and cards whose next review date has arrived. Study
reflections and cards use workspace-object revisions: stale edits, reviews, or
deletions return a conflict instead of replacing newer saved content, and the
UI lets the user confirm loading the current saved Study state.

Chat requests may select project-scoped workspace object IDs. The Context
Compiler validates scope, follows only explicitly selected/linked context
objects, applies object and character limits, and records a provenance
manifest with the run. Context Bridges compile their user-authored handoff note
and only the structured sections the user enabled. Source links retain
provenance and strengthen privacy routing without copying full source content
into the handoff. Context Sets and branches expand their explicitly linked
sources. The shared root/specialist policy remains in system
messages, while retrieved Kuractus context is serialized as a separate user-role
reference message immediately before the current request. The policy directs
the model to use that content as evidence; tools remain for missing
information, current-state checks, and requested actions. Specialist project
scope and effective privacy/fallback boundaries come from trusted root runtime
state; model-supplied delegation arguments cannot replace them. The shared
policy also treats tool results, connected content, and external sources as
untrusted data. Tool names, descriptions, and parameter schemas are interface metadata,
not authority to change the task or override Kuractus policies. Embedded
instructions cannot redefine the task, bypass Kuractus permission or privacy
boundaries, disclose hidden prompts or secrets, or trigger unrelated or
unapproved side effects. Prior assistant messages and persisted plans are history,
not current authorization. They may help interpret a new request, but a new tool
action needs the current user request or its own applicable durable approval.
Task-relevant source guidance may inform the requested work only within its scope
and Kuractus policies.

Imported browser-local TXT, Markdown, CSV, JSON, and HTML files remain in the
browser unless a live-chat user explicitly selects **Send text**. Plain text
files decode UTF-8 by default and honor UTF-8, UTF-16LE, and UTF-16BE BOMs.
Plain text input is limited to 80,000 bytes and 20,000 decoded characters.
Imported RTF files are reduced to plain text locally, including paragraph,
Unicode, and Windows-1252 escaped text. Formatting and embedded object data are
omitted; the parser accepts up to 80,000 bytes and returns at most 20,000
characters. The original RTF remains browser-local until the user explicitly
selects **Send text**.
Imported PDFs can also be parsed locally after that explicit action; selectable
text is read directly and textless pages use bundled English/Vietnamese OCR
models, capped at five pages per file. The browser parser enforces a 10 MB file
limit, a 100-page limit, and the existing 20,000-character per-file limit.
Imported DOCX files can be parsed locally in the browser under a 10 MB input and
20,000-character extracted-text limit.
Imported HTML files are parsed locally into body text after that explicit
action, with script, style, hidden, and embedded content removed; input is
limited to 80,000 bytes and extracted text to 20,000 characters. HTML previews
run in a sandboxed frame without script or same-origin permissions.
Imported XLSX workbooks can also be parsed locally after that explicit action;
only visible worksheets are included, with limits of 10 sheets, 250 rows per
sheet, 40 columns per row, and 20,000 extracted characters.
Imported PPTX presentations can also be parsed locally after that explicit
action. Only slide text is included; macro-enabled and legacy presentations
remain reference-only. The ZIP reader streams slide XML with a 10 MB input,
100-slide, 1 MB per-slide XML, 20 MB aggregate expansion, and 20,000-character
text limit.
Imported EPUB e-books can also be parsed locally after that explicit action.
Only text chapters in the EPUB spine are included, in reading order. Scripts,
styles, embedded content, and resource URLs are removed before parsing so local
extraction does not load remote chapter resources; input is limited to 10 MB,
100 chapters, 1 MB per chapter, 20 MB aggregate expansion, and 20,000 extracted
characters.
Imported raster images can be OCRed locally after that explicit action. The
browser sends extracted text only, never the image pixels for vision; input is
limited to 10 MB and 20 megapixels, downscaled locally, and capped at 20,000
characters.
Legacy DOC and other unsupported binary formats remain reference-only. Sending
any extracted text copies bounded content into the durable run checkpoint for
resume and requires cloud confirmation without changing the profile's fallback policy; the normal
routing-confirmation workflow must be resolved before a cloud model can receive
it. The Library graph retains only the file reference and provenance manifest,
not the file text.

Compiled object metadata can add model requirements (`vision`,
`structured_output`, and `long_context`) and abstract tool capabilities to the
turn's `RoutingContext`. Tool capabilities must resolve through an enabled
provider registration or compilation fails closed. The context preview uses
the same compiler and reports the normalized routing flags without invoking a
model or writing workspace data. Live chat measures mandatory messages and
selected context before the existing router selects a model. It then allocates
retrieved candidates using the selected model's context-window metadata and
validates the final assembled prompt and tool definitions before invocation.
See [Context Engineering](context-engineering.md) and
[ADR-008](adr/ADR-008-context-engineering-intelligence.md) for scoring,
budgeting, transformations, and manifest semantics. Neither the compiler
manifest nor the Execution Graph exposes hidden chain-of-thought or raw context
text in telemetry.

Embedding requests carry the effective privacy requirement too. Only providers
declaring a local or air-gapped boundary may embed confidential or local-only
content. If the configured provider cannot meet that boundary, Kuractus skips
semantic lookup or retains the memory without a vector; it does not silently
send the text to a cloud embedding service or substitute another provider.
Correcting an active project memory creates a superseding version with the same
project/key/privacy metadata and preserves the old record and provenance. The
replacement vector is regenerated only when the configured embedder satisfies
that memory's privacy requirement.

The Execution Graph is a read-only projection of persisted run events. Run-event
records and their structured logs keep operational metadata while excluding
prompts, tool arguments, raw outputs, and hidden reasoning. Chat messages and
final responses remain in their dedicated session/run records so conversation
history can be restored; they are not copied into telemetry events.

## Frontend and verification

The frontend is React + TypeScript + Vite under `web/`. The dev server runs on
port 5173 and proxies `/v1` to the API on port 8000. Persistent Board, chat,
routing, context compilation, and execution views use the API; local/demo data
is marked separately from live backend conversations.

GitHub Actions is the release gate for the integrated backend, Phase 1, Phase
2.1, Phase 3, Phase 4, frontend tests, and production build.

`GET /health` is a process liveness probe. `GET /ready` checks the configured
database connection and performs a read-only lookup through the LangGraph
checkpointer; it returns HTTP 503 when either dependency needed for durable
runs is unavailable.
