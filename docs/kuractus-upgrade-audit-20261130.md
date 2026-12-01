# Kuractus upgrade audit

This audit started from GitHub `main` at `14cf23b2d7e1a0834fdb069299626070bad0b756`
on 2026-11-30. That revision already used a native SQLite sidecar and a
checkpointed LangGraph loop. The startup path still queried Docker from Rust
and the Python tool registry. The Windows snapshot still expected PostgreSQL.
The React Home composer still had manual task modes. [Baseline commit](https://github.com/nhatminh-115/Kuractus/commit/14cf23b2d7e1a0834fdb069299626070bad0b756)

## Milestones and acceptance

| Milestone | Dependency | Acceptance evidence |
| --- | --- | --- |
| Autonomous conversations | Existing graph, registry and checkpoint services | A direct request uses one model call. A dependent task loads selected skills, pauses for approval, verifies steps using observations and resumes from its checkpoint. |
| Native SQLite runtime | Existing Alembic schema and Tauri process supervisor | Start with SQLite, run the packaged embedding and checkpoint smoke check, and exercise sandbox availability only when an approved call needs it. |
| Semantic memory and portable data | Native SQLite and app-owned storage | Rank real multilingual E5 vectors, reindex old passages safely, and restore checksummed databases, Library files and MCP review copies in an empty data root. |
| Provider and research hardening | Scoped tools and effective privacy | Capture actual reasoning payloads. Reject malformed tool submissions and incomplete responses. Block cloud access for protected Library context. Distinguish offline context from live results. |
| Distribution and Windows acceptance | Verified native package and disposable Windows profile | Record per-commit CI results and hashes. Retain per-scenario evidence in the [D1–D7 matrix](windows-desktop-testing.md). |

## Repository hygiene

- Remote Git listed 428 branches besides `main`. By commit ancestry, 90 tips
  were already in `main`. The GitHub pull-request history confirmed 323 more
  tips as merged into `main`. The remaining 15 require individual review.
  There were 372 branch tips dated before November 2026. These counts exclude
  the new feature branch. [Remote branches](https://github.com/nhatminh-115/Kuractus/branches)
- The branch API reported `protected: false` for `main` and returned zero
  applicable branch rules. No branch or settings changes were made during the
  audit. [Branch metadata](https://api.github.com/repos/nhatminh-115/Kuractus/branches/main)
- The tracked workflows run application, sandbox and packaging checks. The audit
  found no CodeQL or dependency scan step in those workflows. The public
  Code Scanning alerts request returned HTTP 401, so account-side alerts could
  not be verified. A one-time `npm audit --omit=dev` reported zero advisories.
  [GitHub Actions](https://github.com/nhatminh-115/Kuractus/actions)
- GitHub listed no releases. The Windows workflow publishes an unsigned
  per-user NSIS installer and checksum as a time-limited Actions artifact.
  No Tauri updater is configured. [GitHub Releases](https://github.com/nhatminh-115/Kuractus/releases)
