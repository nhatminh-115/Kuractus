---
name: research
description: Find scholarly sources, inspect evidence, and substantiate claims.
capabilities:
  - research.search
  - research.sources.read
  - research.evidence.extract
  - research.claims.write
enabled: true
---

# Academic Research Workflow

## When to use
Use this skill when the user asks for scholarly literature discovery, paper comparison, citation-backed claims, or systematic evidence extraction.

## Step-by-step process
1. **Search scholarly sources**: Run targeted queries with `research_search` to identify relevant papers and canonical source IDs.
2. **Inspect primary sections**: Read specific document sections with `read_document_section` rather than relying solely on search abstracts or titles.
3. **Extract grounded evidence**: Use `extract_evidence` to capture exact passages, methodology details, datasets, metrics, and limitations before synthesizing conclusions.
4. **Record claims selectively**: Call `record_research_claim` or `save_research_finding` only when the task benefits from durable project research tracking or the user requests persistence.

## Guardrails & Verification
- Distinguish clearly between directly observed findings, tentative hypotheses, and missing evidence.
- Identify offline or fixture sources transparently as demonstration material when operating in offline/deterministic mode.
- Never fabricate paper titles, authors, DOIs, sample sizes, or benchmark numbers.
