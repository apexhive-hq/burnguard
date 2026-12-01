import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { main } from "../src/cli.js";
import { writeExampleConfig } from "../src/config.js";
import { handleMcpMessage } from "../src/mcp.js";
import { Ledger } from "../src/ledger.js";
import { cleanupDir, cliPath, tempDir, testConfig } from "./helpers.js";

function runCli(argv: string[], stdinText?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath(), ...argv], { env: { ...process.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

describe("cli", () => {
  it("prints help and version without touching a data directory", async () => {
    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /burnguard/i);
    assert.match(help.stdout, /--config/);
    assert.match(help.stdout, /init/);
    assert.match(help.stdout, /--demo/);
    const ver = await runCli(["--version"]);
    assert.equal(ver.code, 0);
    assert.match(ver.stdout, /1\.0\.0/);
  });

  it("inits a config and empty ledger, then reports status", async () => {
    const dir = tempDir("bgcli-");
    const config = path.join(dir, "burnguard.config.json");
    const db = path.join(dir, "burnguard.db");
    const init = await runCli(["--config", config, "--db", db, "--data-dir", dir, "init"]);
    assert.equal(init.code, 0, init.stderr);
    const status = await runCli(["--config", config, "--db", db, "status"]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /Circuit: closed/);
    const report = await runCli(["--config", config, "--db", db, "report", "--json"]);
    assert.equal(report.code, 0, report.stderr);
    const payload = JSON.parse(report.stdout);
    assert.equal(payload.requests, 0);
    const pricing = await runCli(["--config", config, "pricing"]);
    assert.equal(pricing.code, 0, pricing.stderr);
    assert.match(pricing.stdout, /micro-USD/);
    cleanupDir(dir);
  });

  it("requires --yes for reset and supports trip plus budget set", async () => {
    const dir = tempDir("bgcli2-");
    const config = path.join(dir, "burnguard.config.json");
    const db = path.join(dir, "burnguard.db");
    const init = await runCli(["--config", config, "--db", db, "--data-dir", dir, "init"]);
    assert.equal(init.code, 0, init.stderr);
    const no = await runCli(["--config", config, "reset"]);
    assert.notEqual(no.code, 0);
    const trip = await runCli(["--config", config, "trip", "--reason", "manual"]);
    assert.equal(trip.code, 0, trip.stderr);
    assert.match(trip.stdout, /open/);
    const reset = await runCli(["--config", config, "reset", "--yes"]);
    assert.equal(reset.code, 0, reset.stderr);
    assert.match(reset.stdout, /closed/);
    const budget = await runCli(["--config", config, "budget", "set", "--dimension", "global", "--window", "daily", "--micro-usd", "12345"]);
    assert.equal(budget.code, 0, budget.stderr);
    cleanupDir(dir);
  });
});

describe("mcp", () => {
  it("lists tools and returns burnguard_status over in-process JSON-RPC", () => {
    const dir = tempDir("bgmcp-");
    const cfg = testConfig(dir);
    writeExampleConfig(path.join(dir, "cfg.json"), cfg);
    const ledger = new Ledger(cfg.dbPath);
    const listed = handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, cfg, ledger);
    assert.ok(listed);
    const listedObj = JSON.parse(listed as string);
    const names = listedObj.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(names, ["burnguard_status", "burnguard_remaining_budget", "burnguard_record_usage"]);
    assert.ok(!names.includes("burnguard_reset"));
    const status = handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "burnguard_status", arguments: {} } }, cfg, ledger);
    assert.ok(status);
    const statusObj = JSON.parse(status as string);
    assert.match(statusObj.result.content[0].text, /closed|open/);
    ledger.close();
    cleanupDir(dir);
  });

  it("answers burnguard_status over MCP stdio", async () => {
    const dir = tempDir("bgmcp2-");
    const config = path.join(dir, "burnguard.config.json");
    const db = path.join(dir, "burnguard.db");
    const init = await runCli(["--config", config, "--db", db, "--data-dir", dir, "init"]);
    assert.equal(init.code, 0, init.stderr);
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "burnguard_status", arguments: {} } }) + "\n";
    const mcp = await runCli(["--config", config, "--db", db, "mcp"], payload);
    assert.equal(mcp.code, 0, mcp.stderr);
    assert.match(mcp.stdout, /burnguard_status|closed|Circuit|state/);
    cleanupDir(dir);
  });
});
