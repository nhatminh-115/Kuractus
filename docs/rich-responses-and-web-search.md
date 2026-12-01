# Rich responses and Web Search

Conversation supports Markdown headings, paragraphs, emphasis, strikethrough, blockquotes, nested lists, checklists, GFM tables, inline code and fenced code. Code blocks have language labels and copy controls. Ordinary links accept absolute HTTP and HTTPS URLs and open in a separate window with opener access and referrer sharing disabled.

## Response format

Use `[Title](attachment:OBJECT_ID)` for a selected Library file and `![Description](attachment:OBJECT_ID)` for an inline local raster image. The ID must belong to the message's selected context. The image reads the same saved Library bytes as File Preview. PDF and document links open the existing File Preview tab and inherit its format support. A missing original can be reconnected in Library. Remote Markdown images display their alt text without loading pixels.

For a chart, place a single JSON object in a fenced `chart` block.

````markdown
```chart
{"type":"line","title":"Latency by release","labels":["v1","v2"],"series":[{"name":"Median ms","values":[42,31]}]}
```
````

Use `line`, `bar`, or `pie`. Limits are 40 labels, eight series, 24,000 characters in a chart block and finite numeric values with absolute value at most 10¹². A pie chart has at most 12 labels, a single nonnegative series and at least one positive value. Each series has one value per label. All charts have an expandable data table. Invalid input shows its source code.

Use a fenced `mermaid` block beginning with `flowchart LR`, `graph TD` or `sequenceDiagram`. Use up to 8,000 characters, 120 lines and 100 edges. Directives, front matter, HTML, link actions, custom styles and image shapes are rejected. Mermaid runs in strict mode, and Conversation displays the sanitized SVG as an image. Malformed diagrams show their original source.

Markdown blocks are rendered from stored response text. The render component accepts partial text and postpones chart and diagram parsing until the text is complete. The current chat API returns complete replies and approval checkpoints.

## Artifacts

Ask for a standalone report, document, visualization, dashboard or mini-application to invoke the artifact skill. Kuractus saves an artifact as a typed Workspace object in the originating project's namespace. A personal artifact is accessible from its originating conversation. The SQLite Desktop database and its normal backup retain artifacts alongside other Workspace data. Each artifact has a stable UUID, kind, format, title, revision, creation and update timestamps, and SHA-256 digest. The artifact panel reopens the current revision from a conversation. Edits require the expected revision. Kuractus reports a conflict if another edit wins. Message history records the revision that was attached to that message.

Markdown artifacts use the Conversation renderer and support charts, Mermaid and grounded citations. HTML artifacts support semantic HTML, tables, disclosures and form controls for a read-only local document. The runtime supports these interactive patterns.

| Control | Markup |
| --- | --- |
| Show detail | `<details><summary>Evidence</summary>…</details>` |
| Filter table rows | `<input type="search" data-filter="findings" aria-label="Filter findings">` with `<table id="findings">` |
| Sort a column | `<button data-sort="findings" data-column="1">Sort</button>` with zero-based column indices |
| Calculate values | `<output data-operands="one two" data-operation="product"></output>` with two numeric input IDs. Operations are `sum`, `difference`, `product` and `ratio`. |

The HTML preview strips model-supplied scripts, events, navigation, forms, embedded documents and network resources. Its iframe has an opaque origin and allows only a fixed, hash-pinned script for the supported controls. The frame CSP disables network connections, workers, child frames and form submissions. Sandbox restrictions prevent access to the parent, desktop IPC, API token and top-level navigation. Downloads contain the sanitized standalone HTML with the same CSP, or the Markdown text.

## Configure general Web Search

Set these variables on the backend and restart it.

```dotenv
WEB_SEARCH_PROVIDER=tavily
TAVILY_API_KEY=your-tavily-key
```

Get a key in the Tavily dashboard. For the server, use its private `.env` or deployment secrets. Compose forwards the same variables. For Windows Desktop, set them in the Windows user environment or in the environment used to launch Kuractus, then fully exit and relaunch the app so the native sidecar inherits them. Keep the key out of model prompts and `VITE_*` settings. [Tavily setup and pricing](https://docs.tavily.com/documentation/api-credits)

The backend uses Tavily's basic Search endpoint with a query, an optional domain allowlist, a day/week/month/year recency filter and a result limit of 1–10. The adapter requests titles, URLs, snippets, score and the publication-date field where available. Tavily estimates publication or update dates, which Kuractus labels as estimates. On November 30, 2026, Tavily documented one credit per basic search, 1,000 monthly free credits without a card, and $0.008 per credit on pay-as-you-go. Its published terms explain how apps can retain and display result metadata. [Search contract](https://docs.tavily.com/documentation/api-reference/endpoint/search) · [Pricing](https://docs.tavily.com/documentation/api-credits) · [Result retention](https://help.tavily.com/articles/1612400809-storing-caching-retaining-output)

Brave's Search plan documented $5 per 1,000 requests and $5 monthly credits, with freshness controls and an independent web index. Storage rights depend on the plan. Exa documented Search starting at $4 per 1,000 requests, a $10 monthly Starter balance, domain and date filters, and optional highlights. Tavily was selected for its domain and result controls, snippet and relevance fields, published retention guidance, and card-free setup. [Brave API](https://api-dashboard.search.brave.com/app/documentation/web-search) · [Brave pricing](https://api-dashboard.search.brave.com/documentation/pricing) · [Brave storage FAQ](https://brave.com/search/api/) · [Exa API](https://exa.ai/docs/reference/search) · [Exa pricing](https://exa.ai/pricing)

### Evidence and privacy

- The Root Orchestrator loads the general Web Search skill for current public questions and the academic research skill for scholarly sources. Ordinary responses can stay in chat. A tool-capable OpenAI, Anthropic, Gemini or compatible local model uses the same backend tools.
- `web_search` returns snippets. `web_fetch` retrieves the text of a public page independently of the configured search provider. Credible claims should cite the retrieved page, with qualifiers for short snippets and unresolved questions. Use `[Label](cite:SOURCE_ID)` with an observed ID. The response lists grounded sources with their evidence type and preserves IDs, retrieval metadata and canonical URLs across reloads.
- The existing network approval gate presents outbound operations for review. External web tools require public context. Local-only, confidential, internal and unclassified workspace observations are blocked. The same restriction applies after resuming approvals and to subsequent turns that inherit private history. Turns containing uploaded file text stay inside this boundary.
- Page retrieval validates each DNS answer and connects to the approved IP with the original hostname for TLS and HTTP. It checks every redirect, uses standard HTTP(S) ports, disables proxies and cookies across requests, and bounds total time and response sizes. It handles static HTML and plain text. Binary files, scripts and unsupported media are rejected. Extracted text is an untrusted reference for the model.

### Troubleshooting

| Symptom | Check |
| --- | --- |
| General Web Search unavailable | Set the provider and backend key and restart. The tool reports a missing or rejected configuration. |
| Rate-limited | Check Tavily credits and quotas before retrying. |
| Page cannot be retrieved | The destination may require authentication or JavaScript, redirect to a blocked host, or exceed a size, time or media-type limit. Try another public primary source. |
| Source was unverified | Use a source ID returned by the current run. Arbitrary citation IDs have no destination. |
| Artifact version conflict | Open the current version and ask Kuractus to revise that version. |
| Document preview missing | Reconnect its original Library file. The existing File Preview tab shows the supported open action. |

Normal CI uses deterministic model and search fixtures. To exercise network retrieval explicitly, run `python -m scripts.verify_web_search --fetch-only`. With a configured Tavily key, run `python -m scripts.verify_web_search`. Add `--fetch-result` to fetch the first returned source. The command prints domains and source metadata rather than secrets or page contents.

For local browser acceptance, build the web app and run `npm run test:rich-browser` from the web directory. It uses the installed Chrome browser, a temporary authenticated SQLite backend and the Desktop CSP. It drives approval, evidence, chart and diagram rendering, artifact isolation and reopening from persisted Conversation data. `KURACTUS_TEST_PYTHON` can select the test environment's Python interpreter, and `KURACTUS_BROWSER_CHANNEL` can select an installed Edge or Chrome channel.
