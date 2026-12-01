# Changelog

## 1.0.0 — 2026-11-29

Initial MIT release of the BurnGuard CLI, loopback HTTP gateway, SQLite ledger, and stdio MCP server.

- Local-first circuit breaker for OpenAI-compatible, Anthropic, Gemini, and generic HTTP routes, including SSE usage metering.
- Integer micro-USD budgets (hourly, daily, monthly, total, and per conversation), rate and spike guards, loop detection, model allow/deny lists, and fail-closed SSRF.
- Emergency kill file, explicit reset --yes, non-blocking SSRF-checked webhooks, and an offline --demo simulation that does not call paid APIs.
- Documentation and packaging follow-up on the same date: added SECURITY.md, CHANGELOG.md, and .github/workflows/ci.yml (Node 24.20.0, pnpm, README install and test commands). Omitted unpublished GitHub and npm URLs from package.json and README. Delivery is source plus lockfile only; dist and node_modules are not part of the tree.
