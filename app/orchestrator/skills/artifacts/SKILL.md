---
name: artifacts
description: Use for standalone reusable Markdown reports or interactive HTML dashboards; keep ordinary answers and small tables in chat.
capabilities:
  - workspace.artifacts
enabled: true
---

# Artifacts & Deliverables Workflow

## When to use
Use `create_artifact` when the user needs a reusable standalone deliverable (long report, structured document, interactive comparison, or HTML dashboard). Keep ordinary replies, quick summaries, and small tables directly in chat.

## Format & Editing Rules
1. **Pick the right format**: Use `markdown` for reports or long-form docs; use `html` for dashboards or interactive standalone views.
2. **Update safely**: Read an existing artifact (`read_artifact`) before revising if current content is unknown, and pass its `id` and current `revision`.
3. **Bind cleanly in chat**: Link created/updated deliverables with `[Open title](artifact:ID)`.

## HTML Safe-Subset Widgets & Grounding
- HTML previews render a safe subset (headings, semantic sections, lists, tables, progress, meter, `<details><summary>`).
- Filter tables with `<input type="search" data-filter="results" aria-label="Filter results">` paired with `<table id="results">`.
- Sort tables with `<button type="button" data-sort="results" data-column="1">Sort</button>` (0-based column index; rows inside `<tbody>`).
- Compute live values with inputs + `<output data-operands="first second" data-operation="sum">...</output>` (`sum`, `difference`, `product`, `ratio`).
- Cite verified web sources by observation IDs in Markdown artifacts; keep an evidence section in HTML reports and `[label](cite:...)` citations in chat.

## Common Pitfalls
- Never include `<script>` tags, forms, frames, or external CDN URLs/resources in HTML artifacts (stripped by the sandbox) — use native safe widgets and local inline CSS only.
- Do not wrap ordinary short answers or single small tables in an artifact when inline chat is clearer.
- Never omit `id` / `revision` when editing an existing artifact.
