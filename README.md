# BurnGuard

[![CI](https://github.com/apexhive-hq/burnguard/actions/workflows/ci.yml/badge.svg)](https://github.com/apexhive-hq/burnguard/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/burnguard)](https://www.npmjs.com/package/burnguard)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Local-first circuit breaker for AI API and agent spend. Point an SDK or agent base URL at a loopback gateway. BurnGuard meters tokens and estimated cost, enforces budgets, detects loops and spend spikes, and opens the circuit before a bill runs away.

This package is MIT-licensed, single-player software. Every feature is available on a local machine with no account, hardware lock, or paid edition.

- Version: 1.0.0
- License: MIT
- Engine: Node.js 24 or later
- Maintainer: ApexHive Labs <apexhive.hq@proton.me>
- Contact: apexhive.hq@proton.me
- Repository: https://github.com/apexhive-hq/burnguard
- npm: `npx -y burnguard --demo` / `npm install -g burnguard`

## Architecture

```
  Agent / SDK                         BurnGuard                         Provider
  -----------                         ---------                         --------
  OpenAI, Anthropic,                  127.0.0.1:<port>                  HTTPS only
  Gemini, or generic      HTTP       +------------------+    HTTPS     api.openai.com
  HTTP client  ---------> |  allowlist + SSRF guard  | ---------> api.anthropic.com
  (base URL rewrite)                  |  ledger (node:sqlite) |            generativelanguage
                                      |  budget + anomaly     |            and allowlisted hosts
                                      |  circuit breaker      |
                                      +------------------+
                                               |
                                               +--> optional webhook (non-blocking, SSRF-checked)
                                               +--> emergency KILL file
```

The client talks HTTP to BurnGuard. BurnGuard talks HTTPS (or HTTP, in tests and --demo) to an allowlisted upstream. This is a gateway, not a TLS intercepting proxy, and it never installs a root certificate.

## Requirements

- Node.js >= 24.0.0 (uses the built-in `node:sqlite` module)
- pnpm 9+ (or a later pnpm that supports frozen lockfiles)

There are no runtime npm dependencies. Development depends only on `typescript` and `@types/node`.

## Quickstart

Run an offline simulation directly from any empty directory via npm (never calls a paid API):

```bash
npx -y burnguard --demo
npx -y burnguard --help
```

Or install globally: `npm install -g burnguard`.

From a clean copy of the source repository (`git clone https://github.com/apexhive-hq/burnguard.git && cd burnguard`):

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run build:prod
pnpm test
```

Create a local config and empty ledger under a directory you control (paths are always overridable; nothing is written to your user profile unless you point it there):

```bash
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json --db ./tmp-bg/burnguard.db --data-dir ./tmp-bg init
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json --version
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json --help
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json status
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json pricing
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json report
```

Run an offline simulation that never calls a paid API:

```bash
node dist/src/cli.js --demo
```

Start the gateway (binds 127.0.0.1 only by default):

```bash
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json serve
```

Then point an OpenAI-compatible client at http://127.0.0.1:8787 (or the port in your config). Keep your API key on the client. BurnGuard forwards Authorization, x-api-key, x-goog-api-key, and anthropic-api-key to the upstream and never writes them to the ledger or log.

## Configuration

See burnguard.config.example.json and pricing.example.json. Copy and edit them, or let `burnguard init` write a starting config.

Every data path can be overridden, in this order: CLI flag, environment variable, config file, then a .burnguard directory under the current working directory.

| Path        | CLI            | Environment           |
| ----------- | -------------- | --------------------- |
| Config file | --config       | BURNGUARD_CONFIG      |
| Ledger DB   | --db           | BURNGUARD_DB          |
| Data dir    | --data-dir     | BURNGUARD_DATA_DIR    |
| Kill file   | --kill-file    | BURNGUARD_KILL_FILE   |
| Listen port | config listen  | BURNGUARD_PORT        |

Price entries are estimates in integer micro-USD (one millionth of a US dollar) per 1,000,000 tokens. You can override any model. If an upstream response includes an explicit cost field, that value is preferred. Amounts are stored and summed with BigInt; the code does not use parseInt for money.

Budget windows: hourly, daily, monthly, total, and conversation. Dimensions: global, provider, model, project, agent, and conversation. Tests and the default config use UTC so results are reproducible. Set timezone if you want civil-time windows.

Identify a conversation, project, or agent with headers x-burnguard-conversation-id, x-burnguard-project-id, and x-burnguard-agent-id. Select a non-default provider with x-burnguard-provider. Generic HTTP is available at POST /generic/<name>/..., where <name> matches a provider or a customUpstreams entry.

Supported routes:

- OpenAI-compatible: POST /v1/chat/completions, /v1/completions, /v1/responses, /v1/embeddings (including SSE)
- Anthropic: POST /v1/messages (including SSE)
- Gemini: POST /v1beta/models/{model}:generateContent and :streamGenerateContent
- Generic HTTP: POST /generic/<name>/<path>

## Circuit breaker

The circuit opens (fail-closed) when any of the following fire:

- A hard budget ceiling (cost or tokens) would be exceeded
- Request or spend rate exceeds the per-minute cap
- Short-window spend exceeds a trailing baseline by the configured multiplier
- The same request signature (model + route + a short body hash, never the prompt text) repeats too often
- The model is denied, or is missing from a non-empty allow list
- A kill file is present at the configured path
- The config or ledger cannot be read safely

While the circuit is open, BurnGuard returns HTTP 429 with error.code such as circuit_open, budget_exceeded, or kill_file. It does not call the upstream. The JSON body includes the reason and spent / remaining / limit amounts in micro-USD.

### Emergency kill file

Create the file at killFile (default .burnguard/BURNGUARD.KILL). The next request is blocked immediately. burnguard reset --yes will not close the circuit until you delete that file.

### Manual trip and reset

```bash
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json trip --reason ops
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json reset --yes
```

reset requires --yes. MCP tools cannot raise a budget or reset the circuit.

### Webhooks

When the circuit opens, BurnGuard can POST a small JSON event to each configured webhook. Delivery is asynchronous and never blocks the client request path. Webhook URLs go through the same fail-closed SSRF rules: only http/https, host must parse, and private / loopback / link-local / metadata addresses are rejected unless you explicitly set allowPrivateWebhooks (intended for local tests only).

## CLI

burnguard supports --help, --version, --config, --db, --data-dir, --kill-file, and --demo.

Commands: init, serve, status, budget list, budget set, trip, reset, report, mcp, pricing, demo.

```bash
node dist/src/cli.js --config ./tmp-bg/burnguard.config.json budget set --dimension global --window daily --micro-usd 50000000
```

## MCP

burnguard mcp speaks MCP over stdio (Content-Length frames, with newline-delimited JSON also accepted). Tools:

- burnguard_status
- burnguard_remaining_budget
- burnguard_record_usage (for calls that did not pass through the gateway; never send prompts or API keys)

See SECURITY.md for the threat model and vulnerability reporting, and CHANGELOG.md for release notes.

## Security notes

- Default listen address is 127.0.0.1.
- Upstream hosts must be on the allowlist (built-in providers plus customUpstreams). DNS results are checked; private, loopback, link-local, and metadata addresses are rejected. Redirects are re-validated. Fail closed.
- API keys and prompt bodies are not stored. Logs and errors are redacted. The ledger may keep a 16-character signature hash for loop detection.
- allowPrivateUpstreams is off by default and exists so --demo and the test suite can use a loopback mock. Do not enable it against untrusted input.
- Do not bind the gateway to a public interface unless you have a separate access-control layer.

## Development scripts

| Script       | Command                       |
| ------------ | ----------------------------- |
| typecheck    | tsc --noEmit                  |
| build        | tsc                           |
| build:prod   | tsc                           |
| test         | tsc && node --test ./dist/tests/*.test.js |

The test suite uses node:test only. Every case runs; none are skipped. End-to-end tests speak to a local mock upstream, never to a paid API.

## License

MIT. Copyright (c) 2026 ApexHive Labs.
