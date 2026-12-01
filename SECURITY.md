# Security Policy

BurnGuard is a local-first spend circuit breaker. It is MIT-licensed software that you run on your own machine. This document describes the intended security boundary and how to report problems. It is not a guarantee that the software is free of defects.

## Supported versions

The current release is 1.0.0. Security reports against this version are accepted.

## Threat model

BurnGuard is a loopback gateway and ledger, not a TLS intercepting proxy, and it does not install root certificates.

- **Default bind.** The HTTP gateway listens on 127.0.0.1 only unless you change the listen address. Binding to a public interface is unsupported unless you add a separate access-control layer.
- **Upstream SSRF.** Upstream URLs must use http or https and a host on the allowlist. DNS answers are checked; private, loopback, link-local, and metadata addresses are rejected. Redirects are checked again. Failures fail closed: the request is not forwarded.
- **Webhook SSRF.** Circuit-open webhooks are sent in the background and never block the client request path. Webhook URLs go through the same fail-closed SSRF rules. allowPrivateWebhooks defaults to off and is intended only for local tests.
- **Secrets and prompts.** Authorization, x-api-key, and similar headers are forwarded to the upstream and are not written to the SQLite ledger or to logs. Prompt and message bodies are not stored. Logs and error strings are redacted. Loop detection may keep a short signature hash, not the original text.
- **Fail closed.** If the config file or ledger cannot be read safely, traffic is refused rather than allowed through.
- **MCP tools.** The stdio MCP server exposes status, remaining budget, and usage recording. It does not expose tools that raise a budget or reset an open circuit.
- **Emergency stop.** If the configured kill file is present, requests are blocked immediately. burnguard reset --yes will not close the circuit until that file is removed.
- **Manual reset.** Closing the circuit from the CLI requires an explicit --yes flag.
- **Local mocks.** allowPrivateUpstreams defaults to off. It exists so --demo and the test suite can use a loopback mock. Do not enable it for untrusted input.

Price tables are estimates unless an upstream response includes an explicit cost field. Treat BurnGuard as a guardrail, not as a billing system of record.

## Reporting a vulnerability

Please report security issues privately to ApexHive Labs at apexhive.hq@proton.me.

- Do not include live API keys, Authorization headers, or full prompt text in the report if you can avoid it.
- Do not assume a public issue tracker exists for this package.
- Include the BurnGuard version (burnguard --version), Node.js version, and enough context to reproduce the problem.

We will try to acknowledge reports and to fix confirmed issues in a subsequent release of this source tree.
