---
name: artifacts
description: Create or revise a standalone report, document, dashboard, or interactive HTML deliverable.
capabilities:
  - workspace.artifacts
enabled: true
---

# Artifacts & Deliverables Workflow

## When to use
Use `create_artifact` when the user needs a reusable standalone deliverable (report, structured document, interactive comparison, or HTML dashboard). Keep ordinary answers, small tables, charts, and diagrams directly in chat.

## Format & Editing Rules
1. **Choose format**: Use `markdown` for reports, long-form documents, or chart/diagram collections; use `html` for dashboards or interactive standalone deliverables.
2. **Revise safely**: Read an existing artifact (`read_artifact`) before editing when its current content is unknown, and send its `id` and current `revision` when updating it.
3. **Link cleanly**: After a successful operation, cite the returned ID in chat as `[Open title](artifact:ID)` so links and the preview panel bind to the saved artifact.

## HTML Safe-Subset Widgets & Grounding
- HTML previews render a safe subset of HTML including headings, semantic sections, lists, tables, progress, meter, and details/summary. Scripts, forms, frames, and external resources are removed.
- Create native disclosure sections with `<details><summary>...</summary>...</details>`.
- Use `<input type="search" data-filter="results" aria-label="Filter results">` to filter rows in a table with `id="results"`.
- Use `<button type="button" data-sort="results" data-column="1">Sort</button>` to toggle sorting by the second column (`0` is the first); detail rows belong in `<tbody>`.
- For interactive calculations use inputs with IDs and `<output data-operands="first second" data-operation="sum">...</output>` with `sum`, `difference`, `product`, or `ratio`.
- Cite verified web sources by their observation IDs in Markdown artifacts; include an evidence section in HTML reports and keep `[label](cite:...)` citations in conversation. Keep styling local and self-contained.
