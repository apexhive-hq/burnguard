import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startMockUpstream } from "../src/mock-upstream.js";
import { listenGateway, type Gateway } from "../src/proxy.js";
import { Ledger } from "../src/ledger.js";
import { SafeLogger } from "../src/log.js";
import { writeExampleConfig } from "../src/config.js";
import { resetCircuit, readCircuitStatus } from "../src/circuit.js";
import { runDemo } from "../src/demo.js";
import { cleanupDir, postJson, tempDir, testConfig } from "./helpers.js";

const SECRET = "sk-live-super-secret-e2e-key-ABCDEFGH";

describe("e2e gateway", () => {
  let dir: string;
  let mock: Awaited<ReturnType<typeof startMockUpstream>>;
  let ledger: Ledger;
  let gw: Gateway;
  let logPath: string;
  let dbPath: string;

  before(async () => {
    dir = tempDir("bge2e-");
    mock = await startMockUpstream();
    const cfg = testConfig(dir, mock.url);
    writeExampleConfig(path.join(dir, "burnguard.config.json"), cfg);
    logPath = cfg.logPath;
    dbPath = cfg.dbPath;
    ledger = new Ledger(cfg.dbPath);
    gw = await listenGateway(cfg, ledger, new SafeLogger(cfg.logPath));
  });

  after(async () => {
    await gw.close();
    await mock.close();
    ledger.close();
    cleanupDir(dir);
  });

  it("meters a non-streaming OpenAI-compatible chat completion", async () => {
    const before = mock.requestCount;
    const res = await postJson(gw.url + "/v1/chat/completions", { model: "gpt-4o", messages: [{ role: "user", content: "hello billed world" }] }, { authorization: "Bearer " + SECRET });
    assert.equal(res.status, 200);
    assert.equal(mock.requestCount, before + 1);
    assert.ok(ledger.countRequests({ result: "ok" }) >= 1);
    assert.ok(ledger.sumCostMicro({ result: "ok" }) > 0n);
    assert.ok(mock.requests.at(-1)?.hasAuthorization);
  });

  it("meters a streaming chat completion from the final usage block", async () => {
    const before = ledger.sumCostMicro({ result: "ok" });
    const res = await postJson(gw.url + "/v1/chat/completions", { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "stream please" }] }, { authorization: "Bearer " + SECRET });
    assert.equal(res.status, 200);
    assert.match(res.text, /\[DONE\]/);
    assert.ok(ledger.sumCostMicro({ result: "ok" }) > before);
  });

  it("meters Anthropic, Gemini and generic HTTP routes", async () => {
    const before = mock.requestCount;
    const ant = await postJson(gw.url + "/v1/messages", { model: "claude-3-5-haiku-latest", messages: [{ role: "user", content: "hi" }] }, { "x-api-key": SECRET, "anthropic-version": "2023-06-01" });
    assert.equal(ant.status, 200);
    const gem = await postJson(gw.url + "/v1beta/models/gemini-2.5-flash:generateContent", { contents: [{ parts: [{ text: "hi" }] }] }, { "x-goog-api-key": SECRET });
    assert.equal(gem.status, 200);
    const gen = await postJson(gw.url + "/generic/mock/v1/chat/completions", { model: "generic-sim", messages: [] }, { authorization: "Bearer " + SECRET });
    assert.equal(gen.status, 200);
    assert.equal(mock.requestCount, before + 3);
  });

  it("trips the circuit when the budget is exhausted, then returns 429 without calling the mock", async () => {
    const cfg = testConfig(dir, mock.url);
    cfg.budgets.global = { totalMicroUsd: "1" };
    writeExampleConfig(path.join(dir, "burnguard.config.json"), cfg);
    const tightLedger = ledger;
    tightLedger.setBudget("global", "*", "total", 1n, null);
    const spent = tightLedger.sumCostMicro({ result: "ok" });
    assert.ok(spent > 1n);
    const before = mock.requestCount;
    const res = await postJson(gw.url + "/v1/chat/completions", { model: "gpt-4o", messages: [{ role: "user", content: "after budget" }] }, { authorization: "Bearer " + SECRET });
    assert.equal(res.status, 429);
    assert.equal(res.json?.error?.code, "budget_exceeded");
    assert.equal(mock.requestCount, before);
    const again = await postJson(gw.url + "/v1/chat/completions", { model: "gpt-4o", messages: [{ role: "user", content: "still blocked" }] }, { authorization: "Bearer " + SECRET });
    assert.equal(again.status, 429);
    assert.equal(mock.requestCount, before);
    resetCircuit(tightLedger, Date.now(), cfg);
    tightLedger.setBudget("global", "*", "total", 100000000n, null);
  });

  it("rejects unallowlisted hosts and does not forward the request", async () => {
    const isolatedDir = tempDir("bgssrf-");
    const isolatedMock = await startMockUpstream();
    const cfg = testConfig(isolatedDir, isolatedMock.url);
    cfg.providers.openai = { baseUrl: "http://169.254.169.254" };
    cfg.allowPrivateUpstreams = false;
    const isolatedLedger = new Ledger(cfg.dbPath);
    const isolatedGw = await listenGateway(cfg, isolatedLedger, new SafeLogger(cfg.logPath));
    const before = isolatedMock.requestCount;
    const res = await postJson(isolatedGw.url + "/v1/chat/completions", { model: "gpt-4o", messages: [] }, { authorization: "Bearer " + SECRET });
    assert.ok(res.status === 403 || res.status === 502);
    assert.equal(res.json?.error?.code, "ssrf_blocked");
    assert.equal(isolatedMock.requestCount, before);
    await isolatedGw.close();
    await isolatedMock.close();
    isolatedLedger.close();
    cleanupDir(isolatedDir);
  });

  it("opens immediately when the kill file is present and the mock sees no new traffic", async () => {
    const cfg = testConfig(dir, mock.url);
    resetCircuit(ledger, Date.now(), cfg);
    writeFileSync(cfg.killFile, "KILL", "utf8");
    const before = mock.requestCount;
    const res = await postJson(gw.url + "/v1/chat/completions", { model: "gpt-4o", messages: [{ role: "user", content: "kill" }] }, { authorization: "Bearer " + SECRET });
    assert.equal(res.status, 429);
    assert.equal(res.json?.error?.code, "kill_file");
    assert.equal(mock.requestCount, before);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(cfg.killFile);
    resetCircuit(ledger, Date.now(), cfg);
  });

  it("never persists API keys or prompt text in the ledger or log", () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const dump = JSON.stringify(db.prepare("SELECT * FROM usage").all());
    db.close();
    assert.doesNotMatch(dump, /sk-live-super-secret-e2e-key-ABCDEFGH/);
    assert.doesNotMatch(dump, /hello billed world/);
    assert.doesNotMatch(dump, /Bearer /);
    if (existsSync(logPath)) {
      const log = readFileSync(logPath, "utf8");
      assert.doesNotMatch(log, /sk-live-super-secret-e2e-key-ABCDEFGH/);
      assert.doesNotMatch(log, /hello billed world/);
    }
  });
});

describe("demo mode", () => {
  it("runs an offline simulation and trips the circuit without paid APIs", async () => {
    const dir = tempDir("bgdemo-");
    const result = await runDemo({ dataDir: dir, keepData: true });
    assert.ok(result.requestsOk >= 1);
    assert.ok(result.requestsBlocked >= 1);
    assert.equal(result.tripped, true);
    cleanupDir(dir);
  });
});
