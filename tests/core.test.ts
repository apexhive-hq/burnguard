import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { Ledger, windowStartMs } from "../src/ledger.js";
import { evaluateGuard, tripCircuit, resetCircuit, readCircuitStatus } from "../src/circuit.js";
import { loadPriceTable, estimateCost, validatePriceTable } from "../src/pricing.js";
import { killFilePresent } from "../src/killfile.js";
import { cleanupDir, tempDir, testConfig } from "./helpers.js";

describe("ledger and circuit", () => {
  let dir: string;
  let ledger: Ledger;

  beforeEach(() => {
    dir = tempDir();
    ledger = new Ledger(path.join(dir, "burnguard.db"));
  });

  afterEach(() => {
    ledger.close();
    cleanupDir(dir);
  });

  it("records usage in integer micro-USD and sums UTC windows", () => {
    const now = Date.UTC(2026, 10, 29, 12, 30, 0);
    ledger.recordUsage({ tsMs: now, provider: "openai", model: "gpt-4o", promptTokens: 12, completionTokens: 3, totalTokens: 15, costMicroUsd: 60n, route: "/v1/chat/completions", result: "ok" });
    ledger.recordUsage({ tsMs: now + 1000, provider: "openai", model: "gpt-4o", promptTokens: 10, completionTokens: 2, totalTokens: 12, costMicroUsd: 40n, route: "/v1/chat/completions", result: "ok" });
    const start = windowStartMs("daily", now, "UTC");
    assert.equal(start, Date.UTC(2026, 10, 29));
    assert.equal(ledger.sumCostMicro({ sinceMs: start, result: "ok" }), 100n);
    assert.equal(ledger.sumTokens({ sinceMs: start, result: "ok" }), 27n);
  });

  it("trips on hard budget and stays closed for under-budget traffic", () => {
    const cfg = testConfig(dir);
    cfg.budgets.global = { totalMicroUsd: "100" };
    const now = Date.now();
    const ok = evaluateGuard(ledger, cfg, { nowMs: now, provider: "openai", model: "gpt-4o", estimatedCostMicroUsd: 40n, estimatedTokens: 10 });
    assert.equal(ok.allow, true);
    ledger.recordUsage({ tsMs: now, provider: "openai", model: "gpt-4o", promptTokens: 10, completionTokens: 0, totalTokens: 10, costMicroUsd: 40n, route: "/v1/chat/completions", result: "ok" });
    const blocked = evaluateGuard(ledger, cfg, { nowMs: now + 1, provider: "openai", model: "gpt-4o", estimatedCostMicroUsd: 70n, estimatedTokens: 10 });
    assert.equal(blocked.allow, false);
    assert.equal(blocked.code, "budget_exceeded");
    assert.equal(readCircuitStatus(ledger, cfg).state, "open");
  });

  it("enforces a conversation budget independently of the global daily window", () => {
    const cfg = testConfig(dir);
    cfg.budgets.global = { dailyMicroUsd: "1000000", conversationMicroUsd: "25" };
    const now = Date.now();
    ledger.recordUsage({ tsMs: now, provider: "openai", model: "gpt-4o", conversationId: "conv-a", promptTokens: 1, completionTokens: 1, totalTokens: 2, costMicroUsd: 20n, route: "/v1/chat/completions", result: "ok" });
    const blocked = evaluateGuard(ledger, cfg, { nowMs: now + 1, provider: "openai", model: "gpt-4o", conversationId: "conv-a", estimatedCostMicroUsd: 10n, estimatedTokens: 2 });
    assert.equal(blocked.allow, false);
    assert.match(blocked.code, /budget/);
    const other = evaluateGuard(ledger, cfg, { nowMs: now + 2, provider: "openai", model: "gpt-4o", conversationId: "conv-b", estimatedCostMicroUsd: 10n, estimatedTokens: 2 });
    assert.equal(other.allow, true);
  });

  it("opens the circuit when a kill file is present and reset will not clear it", () => {
    const cfg = testConfig(dir);
    assert.equal(killFilePresent(cfg.killFile), false);
    writeFileSync(cfg.killFile, "stop", "utf8");
    const decision = evaluateGuard(ledger, cfg, { nowMs: Date.now(), provider: "openai", model: "gpt-4o", estimatedCostMicroUsd: 1n, estimatedTokens: 1 });
    assert.equal(decision.allow, false);
    assert.equal(decision.code, "kill_file");
    const after = resetCircuit(ledger, Date.now(), cfg);
    assert.equal(after.killFilePresent, true);
    assert.equal(after.state, "open");
  });

  it("detects tight request loops by short signature", () => {
    const cfg = testConfig(dir);
    cfg.loop = { enabled: true, windowSeconds: 60, threshold: 3 };
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      ledger.recordUsage({ tsMs: now + i, provider: "openai", model: "gpt-4o", promptTokens: 1, completionTokens: 1, totalTokens: 2, costMicroUsd: 1n, route: "/v1/chat/completions", result: "ok", signature: "abcdabcdabcdabcd" });
    }
    const decision = evaluateGuard(ledger, cfg, { nowMs: now + 4, provider: "openai", model: "gpt-4o", signature: "abcdabcdabcdabcd", estimatedCostMicroUsd: 1n, estimatedTokens: 1 });
    assert.equal(decision.allow, false);
    assert.equal(decision.code, "loop_detected");
  });

  it("manual trip and explicit reset work, and deny-listed models are blocked", () => {
    const cfg = testConfig(dir);
    tripCircuit(ledger, "manual_trip", "test", Date.now());
    assert.equal(readCircuitStatus(ledger, cfg).state, "open");
    const reset = resetCircuit(ledger, Date.now(), cfg);
    assert.equal(reset.state, "closed");
    cfg.models.deny = ["gpt-secret"];
    const denied = evaluateGuard(ledger, cfg, { nowMs: Date.now(), provider: "openai", model: "gpt-secret", estimatedCostMicroUsd: 1n, estimatedTokens: 1 });
    assert.equal(denied.allow, false);
    assert.equal(denied.code, "model_denied");
  });
});

describe("pricing", () => {
  it("estimates from the built-in table and validates overrides", () => {
    const table = loadPriceTable();
    assert.equal(validatePriceTable(table).length, 0);
    assert.equal(estimateCost(table, "gpt-4o", 12, 3, false), 60n);
  });
});
