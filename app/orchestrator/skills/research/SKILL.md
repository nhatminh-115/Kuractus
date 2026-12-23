---
name: research
description: Use for academic papers, DOIs, and scholarly evidence extraction; do not use for general web pages (use web_research).
capabilities:
  - research.search
  - research.sources.read
  - research.evidence.extract
  - research.claims.write
enabled: true
---

# Academic Research Workflow

## When to use
Use this skill for scholarly literature searches, paper comparisons, DOI verification, and structured evidence extraction from academic sources.

## Step-by-step process
1. **Search scholarly indexes**: Run targeted `research_search` queries to gather candidate papers and canonical source IDs.
2. **Read primary sections**: Inspect relevant sections with `read_document_section` rather than relying solely on titles or abstracts.
3. **Extract grounded evidence**: Use `extract_evidence` to record exact passages, datasets, methods, metrics, and limitations before synthesizing conclusions.
4. **Persist claims selectively**: Call `record_research_claim` or `save_research_finding` only when the user asks for durable project research tracking or the task needs persisted claims.

## Common Pitfalls
- Never fabricate paper titles, authors, DOIs, sample sizes, or benchmark numbers.
- Do not extrapolate conclusions beyond the extracted evidence; explicitly flag missing, conflicting, or offline/fixture demonstration sources.
- Avoid using `research` for live product docs, pricing, or release notes — switch to `web_research`.
