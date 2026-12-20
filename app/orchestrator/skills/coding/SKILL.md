---
name: coding
description: Inspect project code, implement requested changes, and verify the result.
capabilities:
  - workspace.files.read
  - workspace.files.write
  - sandbox.execute
  - code_graph.context
  - code_graph.query
  - code_graph.impact
  - code_graph.trace
enabled: true
---

# Coding Workflow

## When to use
Use this skill when the user asks to inspect, debug, refactor, implement, or verify source code, configuration, or tests inside the workspace.

## Step-by-step process
1. **Locate before reading**: Inspect directory layout and read only the relevant files first (`list_workspace_files`, `read_workspace_file`, or `code_graph.*` if connected) to establish current behavior, existing abstractions, and contracts.
2. **Plan scoped changes**: Identify the minimal, clean edit across affected modules without duplicating logic or modifying unrelated components.
3. **Implement carefully**: Write changes scoped strictly to the workspace and user request (`write_workspace_file`), preserving existing behavior unless asked to alter it.
4. **Verify in sandbox**: When execution is authorized, run focused tests or build checks (`sandbox_python_execute` / `sandbox_shell_execute`) and inspect actual outputs before reporting completion.

## Guardrails
- Never cite files, symbols, or test results you did not directly read or observe in tool output.
- Do not expand scope to unrelated files or swallow errors silently.
- If a check is blocked by permissions, missing tools, or sandbox limits, state clearly what could not run.
