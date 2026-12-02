<div align="center">
  <img src="desktop/src-tauri/icons/kuractus-icon.png" width="112" alt="Kuractus logo" />
  <h1>Kuractus</h1>
  <p><strong>Personal AI Workspace &amp; Governed Agent Runtime</strong></p>
  <p>Carry work across projects, conversations and time — with persistent context and AI execution you can inspect and control.</p>
  <p>
    <img src="https://img.shields.io/badge/version-0.4.0-48d6b3?style=flat-square&labelColor=172327" alt="Version 0.4.0" />
    <img src="https://img.shields.io/badge/desktop-Tauri%202-78bfff?style=flat-square&labelColor=172327" alt="Tauri 2 desktop" />
    <img src="https://img.shields.io/badge/backend-FastAPI-48d6b3?style=flat-square&labelColor=172327" alt="FastAPI backend" />
    <img src="https://img.shields.io/badge/orchestration-LangGraph-f0b15e?style=flat-square&labelColor=172327" alt="LangGraph orchestration" />
  </p>
</div>

> [!WARNING]
> 🚧 **Kuractus is under active development.** Features, interfaces, and architecture are still evolving; some functionality may be incomplete or change between releases.

---

Kuractus is a **persistent personal workspace with a stateful AI execution runtime at its core**. It brings projects, conversations, notes, research, learning material, files and automations into one connected environment.

Most chat interfaces treat each conversation as a temporary exchange. Kuractus is built around continuity: work should remain organized by project, useful context should be recoverable, and model-driven actions should operate within explicit boundaries.

The Windows Desktop application stores workspace data locally by default. Model inference and external research can still use remote providers when the selected route and privacy policy allow them; *local storage does not mean every operation is on-device*.

## Why Kuractus

| Continuity | Control | Inspectability |
| --- | --- | --- |
| Projects, conversations, notes, context and execution history persist as connected workspace state. | Model routing, scoped capabilities, privacy constraints and approval gates define what an agent can do. | Checkpoints, run traces, recovery state and the Board Execution Graph make work observable. |

## Workspace capabilities

### Projects and conversations

- Projects provide a persistent home for related conversations, files, notes, context and execution history.
- Overview, Conversation, Board, Split and Files are different views over the same project workspace.
- Conversation and Board share persisted conversation objects. Branching lets a user explore a direction without replacing the source thread.
- Rich responses support Markdown, code, tables, charts, Mermaid diagrams, file previews and saved artifacts.

### Context and memory

- The Context Compiler assembles bounded context from conversation history, user and project memory, and selected or linked workspace objects.
- Context is resolved against project scope, privacy classification, provenance and model token budgets before invocation.
- Context Bridges and context sets support deliberate handoffs between saved workspace material and a new run.
- Context compaction changes what is sent on a later turn; it does not delete or rewrite the original transcript.

### Research and learning

- Research can combine public web retrieval with academic discovery from sources such as Semantic Scholar and arXiv.
- Research artifacts preserve source, evidence, claim and provenance relationships.
- Verified findings can flow into Notes and Study sessions, with learning cards and review progress retained in the workspace.
- Research Radar presents saved research objects; it does not invent evidence or silently rewrite the underlying artifacts.

### Library, notes and automations

- Library keeps references and indexes for imported or connected material. External files are not silently moved into a Kuractus-owned vault.
- Notes preserve durable knowledge and can be linked to projects.
- Automations support scheduled and webhook-triggered work through a persistent event outbox and scheduler.
- Automation runs retain their origin, approval state, trace and execution history.

---

## Architecture at a glance

The overview below shows the major system boundaries: the desktop workspace, context and governance layers, root orchestrator, integrations, persistence, recovery and observability.

<p align="center">
  <img src="docs/assets/architecture-overview.svg" alt="Kuractus architecture overview" width="100%" />
</p>

### The execution loop

A single root LangGraph StateGraph coordinates model reasoning and tool-backed work. Simple requests can finish with a direct response; tool-backed tasks pass through capability and approval checks, then return their observations to the root runtime.

```mermaid
flowchart LR
    A[Incoming turn] --> B[Load scoped context]
    B --> C[Reason and route]
    C -->|Direct response| H[Persist outcome]
    C -->|Tool-backed task| D[Policy and approval]
    D --> E[Execute scoped capability]
    E --> F[Observe result]
    F -->|Continue| C
    F -->|Complete| H
```

### Context compilation

Context is assembled from explicit workspace sources rather than treating the entire project as one unrestricted prompt.

```mermaid
flowchart LR
    A[Conversation history] --> D[Context Compiler]
    B[User and project memory] --> D
    C[Selected workspace objects] --> D
    D --> E[Scope and privacy filters]
    E --> F[Provenance and token budget]
    F --> G[Model input]
```

### Tool and approval boundary

The model can request a capability, but the runtime validates that request before execution. Approval-required actions pause the run and can resume from its saved state after a decision.

```mermaid
flowchart LR
    A[Prepared tool request] --> B[Capability registry]
    B --> C[Permission policy]
    C -->|Allowed| E[Execute tool]
    C -->|Approval required| D[Approval checkpoint]
    D -->|Approved| E
    D -->|Rejected| F[Return decision]
    E --> G[Observe tool result]
    G --> H[Root orchestrator]
```

## Engineering foundations

### Orchestration and delegation

- **LangGraph StateGraph** provides the root execution state machine and checkpoint integration.
- The root orchestrator owns the effective project scope, privacy constraints, available capabilities and final outcome.
- Coding and Research specialists are bounded child runs for focused work. They inherit parent limits and cannot recursively delegate.
- A tool-backed step is not considered verified until its result has been observed by the run.

### Model routing and execution governance

- Routing profiles can be resolved at system, project and session scope, with supported per-message or temporary overrides.
- Provider metadata distinguishes supported, unsupported and unknown capabilities. Autonomous tool use requires verified function-calling support.
- A capability registry exposes only tools available to the current runtime scope.
- Permission policy and approval checks govern consequential operations, including filesystem writes, shell execution, network access and external side effects.
- Local-only and confidential constraints are enforced at external provider boundaries, not merely displayed as UI preferences.

### Persistence and recovery

| State | Current implementation |
| --- | --- |
| Application data | SQLite for Windows Desktop; PostgreSQL remains available for server deployments. |
| Agent execution checkpoints | A separate SQLite-backed LangGraph checkpoint store. |
| Library files | Desktop app-owned storage or browser IndexedDB, depending on the client. |
| Automation events | Transactional event outbox and persistent scheduler. |
| Run history | Persisted status, approval state, trace events and execution provenance. |

Approval pauses preserve the run so a decision can resume the same execution. Recovery can retry or continue eligible interrupted runs. Stop is cooperative: an in-flight model or tool call may finish before the runtime observes cancellation, and completed side effects cannot be rolled back automatically.

### Isolation and privacy

- Workspace file operations are confined to the configured workspace root.
- The optional Docker sandbox is used for isolated code execution; it is not the normal Windows Desktop runtime or database container.
- The default sandbox profile uses a non-root user, a read-only root filesystem, disabled networking and resource limits.
- MCP tools are discovered from configured servers, validated against their advertised schemas, and still pass through Kuractus capability and permission checks.
- Retrieved web content and tool output are treated as untrusted data. Privacy policy can block external search or model routes before workspace content is sent.
- Operational traces use safe diagnostics; credentials, raw provider response bodies and hidden reasoning are not intended for telemetry.

## Technology

| Layer | Technologies |
| --- | --- |
| Desktop application | Tauri 2, React, TypeScript |
| Backend and API | Python 3.12+, FastAPI, SQLAlchemy |
| Agent orchestration | LangGraph StateGraph |
| Application persistence | SQLite, PostgreSQL |
| Execution checkpoints | LangGraph SQLite checkpointer |
| Context and retrieval | Workspace Object Graph, embeddings, SQLite semantic retrieval, pgvector |
| Tool integrations | Native capability-scoped tools, MCP, web search, academic research |
| Isolated execution | Optional Docker sandbox |
| Frontend build and tests | Vite, TypeScript, Vitest |

## Repository map

| Path | Responsibility |
| --- | --- |
| `app/` | API, orchestration, model routing, memory, tools, approvals, events, research, sandbox and observability |
| `web/` | React workspace UI, projects, Conversation, Board, Library, Notes, Study and Automations |
| `desktop/` | Tauri desktop shell and native Python sidecar lifecycle |
| `docs/` | Product direction, architecture, design decisions and capability documentation |
| `tests/` | Backend, frontend, integration, recovery and end-to-end verification |

## Further documentation

- [Product vision and personal workspace roadmap](docs/PRODUCT_VISION_AND_V1_ROADMAP.md)
- [Current runtime architecture](docs/architecture/current-runtime.md)
- [Rich responses, artifacts and Web Search](docs/rich-responses-and-web-search.md)
- [Architecture decision records](docs/architecture/adr/)
- [Live dogfooding and acceptance notes](docs/dogfooding.md)

---

<p align="center"><sub>Kuractus is an actively developed personal software project. This README describes the current repository architecture; detailed operational contracts and release acceptance status live in the linked documentation.</sub></p>
