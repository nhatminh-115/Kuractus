---
name: coding
description: Use for inspecting/editing code, configs, or running tests; do not use for pure prose or non-code documents (use writing).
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
Use this skill when inspecting, debugging, refactoring, implementing, or verifying source code, configuration, or tests inside the workspace.

## Step-by-step process
1. **Locate before reading**: Check directory layout and targeted code references first (`list_workspace_files`, `code_graph.*` if connected).
2. **Read large files with line ranges**: Call `read_workspace_file` with `start_line` and `end_line` (1-based inclusive) when reading large source files or offloaded command logs (`.kuractus/tool_outputs/*.log`) around reported error lines instead of loading entire outputs.
3. **Plan scoped changes**: Pick the minimal clean edit across affected modules, reusing existing helpers and preserving contracts.
4. **Implement carefully**: Apply edits strictly within workspace scope (`write_workspace_file`) without altering unrelated files.
5. **Verify in sandbox**: Run focused tests or build checks (`sandbox_python_execute` / `sandbox_shell_execute`). If a tool summary points to `.kuractus/tool_outputs/<id>.log`, inspect only the relevant error/failure line ranges before retrying.

## Common Pitfalls
- Never edit a file before reading its current contents.
- Never delete, skip, or weaken tests just to make checks pass.
- Do not ignore folded log tails or mid-log error lines; verify root causes directly from line ranges.
- Never cite files, symbols, or test results you did not directly observe in tool output.
