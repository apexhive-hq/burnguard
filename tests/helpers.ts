import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig } from "../src/config.js";
import type { AppConfig } from "../src/types.js";

export function tempDir(prefix = "bg-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
  } catch {
    // best-effort cleanup on Windows file locks
  }
}

export function testConfig(dir: string, mockUrl?: string): AppConfig {
  const cfg = defaultConfig(dir);
  cfg.dataDir = dir;
  cfg.dbPath = path.join(dir, "burnguard.db");
  cfg.logPath = path.join(dir, "burnguard.log");
  cfg.killFile = path.join(dir, "BURNGUARD.KILL");
  cfg.listen = { host: "127.0.0.1", port: 0 };
  cfg.timezone = "UTC";
  cfg.allowPrivateUpstreams = Boolean(mockUrl);
  cfg.allowPrivateWebhooks = false;
  cfg.spike.enabled = false;
  cfg.loop.enabled = false;
  cfg.rateLimits = { requestsPerMinute: 1000, microUsdPerMinute: "1000000000" };
  cfg.budgets.global = { dailyMicroUsd: "10000000" };
  cfg.webhooks = [];
  if (mockUrl) {
    cfg.providers.openai = { baseUrl: mockUrl };
    cfg.providers.anthropic = { baseUrl: mockUrl };
    cfg.providers.google = { baseUrl: mockUrl };
    cfg.customUpstreams = [{ name: "mock", baseUrl: mockUrl, hosts: ["127.0.0.1"] }];
  }
  return cfg;
}

export function cliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
}

export async function postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}
