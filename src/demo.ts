import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig, writeExampleConfig } from "./config.js";
import { Ledger } from "./ledger.js";
import { listenGateway } from "./proxy.js";
import { startMockUpstream } from "./mock-upstream.js";
import { SafeLogger } from "./log.js";
import { readCircuitStatus, remainingBudgets } from "./circuit.js";
import { formatUsd } from "./money.js";
import { ensureDir } from "./paths.js";

export interface DemoResult {
  requestsOk: number;
  requestsBlocked: number;
  tripped: boolean;
  reason: string | null;
  dataDir: string;
}

async function postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer sk-demo-not-a-real-key", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

export async function runDemo(options?: { dataDir?: string; keepData?: boolean }): Promise<DemoResult> {
  const dataDir = options?.dataDir ?? mkdtempSync(path.join(tmpdir(), "bgdemo-"));
  ensureDir(dataDir);
  const mock = await startMockUpstream();
  const cfg = defaultConfig(dataDir);
  cfg.dataDir = dataDir;
  cfg.dbPath = path.join(dataDir, "burnguard.db");
  cfg.logPath = path.join(dataDir, "burnguard.log");
  cfg.killFile = path.join(dataDir, "BURNGUARD.KILL");
  cfg.listen = { host: "127.0.0.1", port: 0 };
  cfg.allowPrivateUpstreams = true;
  cfg.providers.openai = { baseUrl: mock.url };
  cfg.budgets.global = { dailyMicroUsd: "50", hourlyMicroUsd: null, monthlyMicroUsd: null, totalMicroUsd: "50" };
  cfg.rateLimits = { requestsPerMinute: 1000, microUsdPerMinute: "1000000" };
  cfg.spike.enabled = false;
  cfg.loop.enabled = false;
  cfg.webhooks = [];
  const configPath = path.join(dataDir, "burnguard.config.json");
  writeExampleConfig(configPath, cfg);
  const ledger = new Ledger(cfg.dbPath);
  const log = new SafeLogger(cfg.logPath);
  const gw = await listenGateway(cfg, ledger, log);
  let requestsOk = 0;
  let requestsBlocked = 0;
  try {
    process.stdout.write("BurnGuard --demo starting offline simulation (no paid APIs)." + "\n");
    process.stdout.write("Gateway: " + gw.url + "  Mock upstream: " + mock.url + "\n");
    for (let i = 0; i < 8; i++) {
      const result = await postJson(gw.url + "/v1/chat/completions", {
        model: "gpt-4o",
        messages: [{ role: "user", content: "ping" }],
      });
      if (result.status === 200) {
        requestsOk += 1;
        process.stdout.write("  request " + String(i + 1) + ": 200 recorded" + "\n");
      } else {
        requestsBlocked += 1;
        const err = result.json as { error?: { code?: string; reason?: string } };
        process.stdout.write("  request " + String(i + 1) + ": " + String(result.status) + " " + (err.error?.code ?? "blocked") + "\n");
      }
    }
    const status = readCircuitStatus(ledger, cfg);
    const remaining = remainingBudgets(ledger, cfg, { nowMs: Date.now(), provider: "openai", model: "gpt-4o", estimatedCostMicroUsd: 0n, estimatedTokens: 0 });
    const daily = remaining.find((row) => row.dimension === "global" && row.window === "daily");
    process.stdout.write("Circuit: " + status.state + (status.reason ? " (" + status.reason + ")" : "") + "\n");
    if (daily) {
      process.stdout.write("Global daily spend: " + formatUsd(daily.spentMicroUsd) + " / limit " + (daily.limitMicroUsd === null ? "none" : formatUsd(daily.limitMicroUsd)) + "\n");
    }
    process.stdout.write("Upstream requests accepted by mock: " + String(mock.requestCount) + "\n");
    return {
      requestsOk,
      requestsBlocked,
      tripped: status.state === "open",
      reason: status.reason,
      dataDir,
    };
  } finally {
    await gw.close();
    await mock.close();
    ledger.close();
    if (!options?.keepData && !options?.dataDir) {
      try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch { /* ignore */ }
    }
  }
}
