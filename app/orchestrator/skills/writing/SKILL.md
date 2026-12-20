---
name: writing
description: Draft or revise content for a specific audience and deliverable.
capabilities:
  - workspace.files.read
  - workspace.files.write
enabled: true
---

# Writing & Editorial Workflow

## When to use
Use this skill when the user asks to draft, edit, restructure, translate, or polish documentation, proposals, summaries, or workspace text deliverables.

## Step-by-step process
1. **Clarify audience & constraints**: Match the intended audience, tone, format, language, length, and purpose of the deliverable.
2. **Ground revisions in source text**: When revising existing material, inspect the original text first (`read_workspace_file` if stored in the workspace) and preserve factual accuracy and authorial meaning.
3. **Write & refine**: Organize clearly with direct structure, active phrasing, and clean formatting; avoid filler and unrequested rewrites outside scope.
4. **Final review**: Check the finished text against every requirement (formatting, terminology consistency, language register, and completeness) before saving or responding.

## Guardrails
- Use workspace file tools (`read_workspace_file`, `write_workspace_file`) only when working with files in the workspace or explicitly asked to save.
- Keep ordinary text responses directly in chat rather than writing unneeded files.
