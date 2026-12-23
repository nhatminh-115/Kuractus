---
name: writing
description: Use for drafting, editing, translating, or polishing prose/docs; do not use for source code edits (use coding) or standalone HTML dashboards (use artifacts).
capabilities:
  - workspace.files.read
  - workspace.files.write
enabled: true
---

# Writing & Editorial Workflow

## When to use
Use this skill when drafting, editing, restructuring, translating, or polishing documentation, proposals, notes, summaries, or prose deliverables.

## Step-by-step process
1. **Align on audience & constraints**: Match the target reader, tone, language register, structure, and length limits.
2. **Read source text first**: For revisions of workspace files, inspect the original (`read_workspace_file`, using `start_line`/`end_line` for long files) to preserve factual accuracy and intent.
3. **Draft & tighten**: Lead with clear structure, concrete phrasing, and consistent terminology; cut filler without losing nuance.
4. **Final check**: Verify completeness, formatting, tone consistency, and factual alignment before saving or responding.

## Common Pitfalls
- Never invent facts, dates, quotes, or citations to smooth over gaps in source material.
- Avoid unrequested scope creep (do not rewrite unrelated sections or save files when the user only asked for an in-chat reply).
- Do not use `writing` to patch application source code or build interactive HTML dashboards; switch to `coding` or `artifacts`.
