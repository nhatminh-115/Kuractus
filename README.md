# Kuractus

> **A persistent personal AI workspace and governed agent runtime for long-running knowledge work.**

Kuractus brings a project-based workspace and a stateful AI execution runtime into one environment. It is designed for work that spans conversations and sessions: keeping project context connected, researching and organizing knowledge, producing useful artifacts, and delegating bounded tasks to models and tools without losing control of what the system can access or change.

Rather than treating every chat as an isolated prompt, Kuractus connects conversations, selected context, workspace objects, research, notes, automations, and execution history into persistent state that can be inspected and recovered.

The product is designed primarily as a **single-person desktop workspace**. The Windows Desktop app stores application data locally by default. Hosted model providers and external research services are supported, but local storage does not imply that every inference or search stays on-device; privacy and routing policy govern those boundaries.

---

## What Kuractus brings together

### A persistent workspace

Kuractus organizes work around projects rather than isolated chat threads.

- **Home and Projects** provide an entry point into ongoing work.
- Each project brings together **Overview, Conversation, Board, Split, and Files** views.
- Conversation and Board operate on the same persisted project conversation graph. A user can branch a conversation from a selected message and keep the branch independent from its source.
- **Library** references and indexes material without silently moving the user's external files into a Kuractus-owned vault.
- **Notes** preserve durable knowledge, while **Study** turns supported findings into sessions and reviewable learning cards.
- **Automations** provide scheduled and event-triggered workflows with persistent run history.

### Context that stays scoped and inspectable

Kuractus does not treat the entire workspace as one prompt.

- Project and session scope are resolved before a run starts.
- The Context Compiler assembles bounded context from conversation history, memory, and explicitly selected or linked workspace objects.
- Context selection observes privacy classifications, source scope, model context budgets, and provenance.
- Context Bridges and context sets make deliberate handoffs between saved workspace material and a new run.
- Manual context compaction can reduce the context sent on a later turn without deleting the original conversation transcript.

### A governed agent runtime

Kuractus uses a **single root orchestrator** to coordinate model reasoning, tool execution, and bounded specialist work.

- A provider-neutral Model Router resolves model calls using routing profiles, provider capabilities, and execution constraints.
- The root runtime can answer directly or follow an ordered plan that uses scoped tools and specialist child runs.
- Coding and Research specialists inherit the parent run's scope and limits; they are not an unrestricted peer-agent swarm.
- A capability registry and permission policy control which tools are available and under what conditions.
- Consequential operations can pause for explicit approval and resume from the saved execution state.

### Research, learning, and artifacts

- Research workflows can combine public web search with scholarly discovery from sources such as Semantic Scholar and arXiv, with Crossref used for bibliographic metadata fallback.
- Research artifacts preserve source, evidence, claim, and provenance relationships in the workspace.
- Research Radar provides a read-only view over saved research objects.
- Verified findings can feed Study sessions, reflections, and reviewable learning cards.
- Conversations support rich Markdown, code, tables, charts, Mermaid diagrams, file previews, and saved document artifacts.

### Durable automations and execution history

- A transactional event outbox and persistent scheduler support one-shot, recurring, and webhook-triggered work.
- Runs retain their status, trace events, approval state, and checkpointed execution state.
- Interrupted work can be recovered or resumed where the run's state and operation allow it.
- Chat retries use stable turn identity to avoid accidentally executing an already-admitted turn twice.
- Stop requests are cooperative: an in-flight model or tool call may finish before the runtime observes cancellation.
- The Inspector and Board Execution Graph expose operational progress and safe diagnostics without turning hidden model reasoning into telemetry.

---

## Architecture overview

The diagram shows the main runtime boundaries and how workspace context, policy, tools, persistence, recovery, and observability interact. It is a conceptual map of the current implementation, not a sequence of every internal function call.

```mermaid
flowchart TB
  subgraph CONTEXT["MEMORY & CONTEXT"]
    direction LR
    History["Conversation history"]
    Memory["User and project memory"]
    WorkspaceGraph["Workspace Object Graph<br/>selected Board items · notes · context links"]
    Compiler["Context Compiler<br/>scope · privacy · token budget · provenance"]
    History --> Compiler
    Memory --> Compiler
    WorkspaceGraph --> Compiler
  end

  subgraph GOVERNANCE["MODEL ROUTING & EXECUTION POLICY"]
    direction LR
    Router["ModelRouter<br/>provider and model selection"]
    Constraints["Run constraints<br/>privacy · local-only · project scope"]
    Capabilities["Capability registry<br/>tool scope and permission policy"]
    Approval["Approval service<br/>approve · reject · edit"]
  end

  subgraph INTEGRATIONS["TOOLS & SPECIALIST RUNTIMES"]
    direction LR
    WorkspaceTools["Workspace tools<br/>files · artifacts · workspace objects"]
    MCP["Configured MCP servers"]
    Research["Web search and academic research"]
    Sandbox["Optional Docker execution sandbox"]
    Specialists["Bounded Coding and Research<br/>specialist child runs"]
  end

  UI["React and TypeScript workspace<br/>packaged in the Tauri Desktop app"]
  API["FastAPI application API"]
  Tauri["Tauri desktop shell<br/>supervises the native Python sidecar"]

  UI --> API
  Tauri -. process lifecycle .-> API
  API --> Load["load_context"]

  subgraph CORE["DURABLE AGENT RUNTIME · LANGGRAPH STATEGRAPH"]
    direction LR
    Load --> Reason["reason<br/>model invocation"]
    Reason --> Decision["route_decision"]
    Decision -->|Direct response| Update["update_memory"]
    Decision -->|Tool or specialist work| Execute["execute_tool"]
    Execute --> Observe["observe"]
    Observe -->|Continue the task| Reason
    Observe -->|Complete the task| Update
  end

  Compiler --> Load
  Reason -. selected provider .-> Router
  Constraints -. constrain context and execution .-> Compiler
  Capabilities -. authorize tool calls .-> Execute
  Execute -->|Approval required| Approval
  Approval -->|Resume the same run| Execute

  Execute --> WorkspaceTools
  Execute --> MCP
  Execute --> Research
  Execute --> Sandbox
  Execute --> Specialists
  WorkspaceTools --> Observe
  MCP --> Observe
  Research --> Observe
  Sandbox --> Observe
  Specialists --> Observe

  subgraph DATA["APPLICATION DATA & WORKSPACE STORAGE"]
    direction LR
    AppDB["Application database<br/>SQLite on Windows Desktop<br/>PostgreSQL for server deployments"]
    Checkpoints["Separate LangGraph checkpoint store<br/>SQLite"]
    LibraryFiles["Library file storage<br/>Desktop app storage or browser IndexedDB"]
    Scheduler["Transactional event outbox<br/>persistent scheduler and webhook events"]
  end

  Update --> AppDB
  WorkspaceGraph <--> AppDB
  API <--> Scheduler
  CORE -. checkpointed run state .-> Checkpoints
  Approval -. pending approval state .-> Checkpoints
  WorkspaceGraph -. file references .-> LibraryFiles

  subgraph OPERATIONS["RECOVERY & OBSERVABILITY"]
    direction LR
    Recovery["Recovery and continuation<br/>resume · retry · cooperative Stop"]
    Trace["Run trace and safe diagnostics"]
    Inspector["Inspector and Board<br/>Execution Graph"]
  end

  Execute --> Trace
  Observe --> Trace
  Update --> Trace
  Checkpoints --> Recovery
  Recovery --> API
  Trace --> Inspector

  classDef teal fill:#102d2a,stroke:#36b99a,color:#e8fff8,stroke-width:1.5px;
  classDef amber fill:#332617,stroke:#e8a23a,color:#fff4df,stroke-width:1.5px;
  classDef blue fill:#142b3b,stroke:#55b8ec,color:#eaf7ff,stroke-width:1.5px;
  classDef neutral fill:#20282b,stroke:#83949a,color:#f0f4f5,stroke-width:1.2px;

  class History,Memory,WorkspaceGraph,Compiler,AppDB,LibraryFiles teal;
  class Router,Constraints,Capabilities,Approval,Reason,Decision,Execute,Update,Checkpoints amber;
  class MCP,Research,Sandbox,Specialists,Trace,Inspector blue;
  class UI,API,Tauri,Load,Observe,WorkspaceTools,Scheduler,Recovery neutral;
```

### How a run progresses

The root LangGraph StateGraph is built around a compact execution loop:

1. **Load context** — resolve the current conversation, project scope, selected workspace context, and effective constraints.
2. **Reason** — invoke the selected model through the provider-neutral routing layer.
3. **Route the result** — either produce a direct response or continue with a tool-backed or delegated task.
4. **Execute under policy** — validate the requested capability and tool scope; pause for approval when required.
5. **Observe** — record the tool result and determine whether the task needs another reasoning step.
6. **Update and persist** — save the outcome, workspace changes, and run events.

A direct answer can finish without a tool call. Tool-backed work loops from observation back to reasoning until the task is complete or the run reaches a blocked, failed, cancelled, or approval-paused state.

---

## Engineering foundations

### Orchestration and delegation

- **LangGraph StateGraph** provides the root execution state machine and checkpoint integration.
- The root orchestrator owns the effective project scope, privacy constraints, available capabilities, and final outcome.
- Specialist runs are bounded children for work such as Coding and Research. They inherit the parent's execution boundaries and cannot recursively delegate.
- Ordered task plans distinguish completed, pending, and blocked work. A tool-backed step is not treated as verified until its result has been observed.

### Context engineering and workspace graph

- Workspace objects represent durable conversations, notes, context handoffs, context sets, branches, research artifacts, learning objects, and execution provenance where supported.
- Explicit edges describe relationships and context flow. Board layout is stored separately from semantic relationships.
- The Context Compiler applies project scope, explicit selection, privacy classification, source limits, and token budgets before model invocation.
- A provenance manifest records which workspace objects informed a run.
- Context compaction changes the context used by a later request; it does not rewrite or delete the original transcript.

### Model routing and tool governance

- Routing profiles can be resolved at system, project, and session scope, with per-message or temporary overrides where supported.
- Provider capability metadata distinguishes supported, unsupported, and unknown capabilities. Autonomous tool use requires verified function-calling support.
- Tools are registered with explicit capabilities and exposed only within the current runtime scope.
- Unknown capabilities do not silently receive permission. High-risk operations and capabilities such as filesystem writes, shell execution, network access, and external side effects are subject to the approval policy.
- Local-only and confidential constraints are enforced at external provider boundaries, not merely displayed as UI preferences.

### Durable state and recovery

- Windows Desktop stores application data in a local SQLite database and LangGraph checkpoints in a separate SQLite store.
- PostgreSQL remains available for server deployments; semantic memory uses the corresponding SQLite or pgvector store.
- Approval pauses preserve the run state so a decision can resume the same execution.
- The event outbox and scheduler persist automation triggers and execution history.
- Recovery, idempotent turn admission, and cooperative cancellation are designed for interruption as normal runtime conditions.

### Isolation and privacy

- Workspace file operations are confined to the configured workspace root.
- The optional Docker sandbox runs code in a constrained container with a non-root user, a read-only root filesystem, disabled networking by default, and resource limits.
- External MCP tools are discovered from configured servers, validated against their advertised schemas, and still pass through Kuractus capability and permission checks.
- Research and web retrieval treat external content as untrusted reference data. Privacy policy can block external search or model routes before workspace content is sent.
- Operational traces use sanitized payloads and safe provider diagnostics; raw credentials, provider response bodies, and hidden reasoning are not intended for telemetry.

---

## Technology

| Layer | Technologies |
| --- | --- |
| Desktop application | Tauri 2, React, TypeScript |
| Backend and API | Python, FastAPI, SQLAlchemy |
| Agent orchestration | LangGraph StateGraph |
| Application persistence | SQLite on Windows Desktop; PostgreSQL for server deployments |
| Execution checkpoints | Separate SQLite-backed LangGraph checkpointer |
| Context and retrieval | Workspace Object Graph, embedding providers, SQLite semantic retrieval, pgvector |
| Tool integrations | Capability-scoped native tools, MCP, web search, academic research |
| Isolated execution | Optional Docker sandbox |
| Frontend build and testing | Vite, TypeScript, Vitest |

---

## Repository structure

| Path | Responsibility |
| --- | --- |
| `app/` | Backend API, orchestration, model routing, memory, tools, approvals, events, research, sandbox, and observability |
| `web/` | React workspace UI, Conversation, Board, Library, Notes, Study, Automations, and project views |
| `desktop/` | Tauri desktop shell and native Python sidecar lifecycle |
| `docs/` | Product direction, current architecture, design decisions, and capability documentation |
| `tests/` | Backend, frontend, integration, recovery, and end-to-end verification |

---

## Further documentation

- [Product vision and personal workspace roadmap](docs/PRODUCT_VISION_AND_V1_ROADMAP.md)
- [Current runtime architecture](docs/architecture/current-runtime.md)
- [Rich responses, artifacts, and Web Search](docs/rich-responses-and-web-search.md)
- [Architecture decision records](docs/architecture/adr/)
- [Live dogfooding and acceptance notes](docs/dogfooding.md)

---

Kuractus is an actively developed personal software project. The README describes the current repository architecture and product surfaces; implementation-level contracts and operational procedures remain in the linked documentation.
