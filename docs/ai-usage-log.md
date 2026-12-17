# AI usage log

- Tool: GitHub Copilot (AI coding assistant).
- Scope: reviewed `DESIGN_BASELINE.md`; audited the existing operations module; implemented telemetry validation/priority handling, vehicle telemetry synchronization through the fleet service, alert evaluation/deduplication/notifications, alert status APIs, and the 30-second operational retention tick.
- Human review: generated changes require review and validation by the project owner before deployment; no claim is made that the entire baseline is complete.
- Tool: GitHub Copilot (AI coding assistant), 2026-12-17.
- Scope: reviewed `PROMPT_hoan_thien_EMobilityHub.md`, the available design baseline, workspace routes/repos, existing tests, and UI routing. Fixed transaction-scoped schema metadata lookups for fleet/reservation; added ownership/required-field checks and owner-scoped hold release for parking/charging; removed password hashes from account responses; rejected Hub capacity reductions below current use/holds; corrected the charging-hours report expression to use the demo clock; and mapped missing-DB errors to an explicit 503. Added an initial traceability matrix and decisions for missing source specs and the no-deposit baseline conflict.
- Validation: `node --check` passed for backend source files and `npm --prefix frontend run build` succeeded. PostgreSQL was not reachable on local port 5432, so backend DB tests and browser walkthrough were not run. No server, seed, cloud database, deployment, or push was used. The workspace did not expose a Git repository, so no local commit was created.
- Human review: the changes are not claimed as fully complete; database-backed regression tests and review against missing Submission 1/3 specs remain necessary.
