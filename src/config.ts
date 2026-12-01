import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import type { AppConfig, BudgetLimits, BudgetsConfig } from "./types.js";
import { defaultDataDir, ensureDir, envOverride, resolveUserPath, type PathOverrides } from "./paths.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function defaultConfig(cwd?: string): AppConfig {
  const dataDir = defaultDataDir(cwd);
  return {
    listen: { host: "127.0.0.1", port: 8787 },
    dataDir,
    dbPath: path.join(dataDir, "burnguard.db"),
    logPath: path.join(dataDir, "burnguard.log"),
    killFile: path.join(dataDir, "BURNGUARD.KILL"),
    timezone: "UTC",
    allowPrivateUpstreams: false,
    allowPrivateWebhooks: false,
    providers: {
      openai: { baseUrl: "https://api.openai.com" },
      anthropic: { baseUrl: "https://api.anthropic.com" },
      google: { baseUrl: "https://generativelanguage.googleapis.com" },
      groq: { baseUrl: "https://api.groq.com" },
      together: { baseUrl: "https://api.together.xyz" },
      openrouter: { baseUrl: "https://openrouter.ai/api" },
    },
    customUpstreams: [],
    budgets: { global: { dailyMicroUsd: "50000000" } },
    rateLimits: { requestsPerMinute: 120, microUsdPerMinute: "5000000" },
    spike: { enabled: true, shortWindowSeconds: 60, baselineWindowSeconds: 600, multiplier: 5 },
    loop: { enabled: true, windowSeconds: 30, threshold: 8 },
    models: { allow: [], deny: [] },
    circuit: { halfOpenAfterMs: 0, halfOpenMaxProbes: 1 },
    webhooks: [],
    pricingFile: "",
    bodyLimitBytes: 16 * 1024 * 1024,
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError("expected object at " + label);
  }
  return value as Record<string, unknown>;
}

function optString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function optBool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function optPort(v: unknown, fallback: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) {
    return fallback;
  }
  return v;
}

function mergeLimits(base: BudgetLimits | undefined, extra: Record<string, unknown> | undefined): BudgetLimits {
  const src = extra ?? {};
  return {
    hourlyMicroUsd: strOrNull(src.hourlyMicroUsd, base?.hourlyMicroUsd),
    dailyMicroUsd: strOrNull(src.dailyMicroUsd, base?.dailyMicroUsd),
    monthlyMicroUsd: strOrNull(src.monthlyMicroUsd, base?.monthlyMicroUsd),
    totalMicroUsd: strOrNull(src.totalMicroUsd, base?.totalMicroUsd),
    conversationMicroUsd: strOrNull(src.conversationMicroUsd, base?.conversationMicroUsd),
    hourlyTokens: strOrNull(src.hourlyTokens, base?.hourlyTokens),
    dailyTokens: strOrNull(src.dailyTokens, base?.dailyTokens),
  };
}

function strOrNull(v: unknown, fallback?: string | null): string | null | undefined {
  if (v === null) {
    return null;
  }
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") {
    return String(v);
  }
  return fallback;
}

export function parseConfig(raw: unknown, overrides: PathOverrides, cwd?: string): AppConfig {
  const base = defaultConfig(cwd);
  const obj = asRecord(raw, "root");
  const listenObj = obj.listen ? asRecord(obj.listen, "listen") : {};
  const host = optString(listenObj.host) ?? base.listen.host;
  const portFromEnv = envOverride("BURNGUARD_PORT");
  const port = portFromEnv ? optPort(Number(portFromEnv), base.listen.port) : optPort(listenObj.port, base.listen.port);
  const dataDir = resolveUserPath(
    overrides.dataDir ?? envOverride("BURNGUARD_DATA_DIR") ?? optString(obj.dataDir) ?? base.dataDir,
    cwd,
  );
  const dbPath = resolveUserPath(
    overrides.dbPath ?? envOverride("BURNGUARD_DB") ?? optString(obj.dbPath) ?? path.join(dataDir, "burnguard.db"),
    cwd,
  );
  const logPath = resolveUserPath(
    overrides.logPath ?? envOverride("BURNGUARD_LOG") ?? optString(obj.logPath) ?? path.join(dataDir, "burnguard.log"),
    cwd,
  );
  const killFile = resolveUserPath(
    overrides.killFile ?? envOverride("BURNGUARD_KILL_FILE") ?? optString(obj.killFile) ?? path.join(dataDir, "BURNGUARD.KILL"),
    cwd,
  );
  const pricingFileRaw = overrides.pricingFile ?? optString(obj.pricingFile) ?? "";
  const pricingFile = pricingFileRaw ? resolveUserPath(pricingFileRaw, cwd) : "";
  const providers = { ...base.providers };
  if (obj.providers && typeof obj.providers === "object") {
    for (const [name, cfg] of Object.entries(obj.providers as Record<string, { baseUrl?: string }>)) {
      if (cfg && typeof cfg.baseUrl === "string") {
        providers[name] = { baseUrl: cfg.baseUrl };
      }
    }
  }
  const customUpstreams = Array.isArray(obj.customUpstreams) ? obj.customUpstreams as AppConfig["customUpstreams"] : [];
  const budgetsObj = obj.budgets && typeof obj.budgets === "object" ? obj.budgets as Record<string, unknown> : {};
  const budgets: BudgetsConfig = {
    global: mergeLimits(base.budgets.global, budgetsObj.global as Record<string, unknown> | undefined),
    provider: (budgetsObj.provider ?? {}) as Record<string, BudgetLimits>,
    model: (budgetsObj.model ?? {}) as Record<string, BudgetLimits>,
    project: (budgetsObj.project ?? {}) as Record<string, BudgetLimits>,
    agent: (budgetsObj.agent ?? {}) as Record<string, BudgetLimits>,
    conversation: (budgetsObj.conversation ?? {}) as Record<string, BudgetLimits>,
  };
  const rate = obj.rateLimits && typeof obj.rateLimits === "object" ? obj.rateLimits as Record<string, unknown> : {};
  const spike = obj.spike && typeof obj.spike === "object" ? obj.spike as Record<string, unknown> : {};
  const loop = obj.loop && typeof obj.loop === "object" ? obj.loop as Record<string, unknown> : {};
  const models = obj.models && typeof obj.models === "object" ? obj.models as Record<string, unknown> : {};
  const circuit = obj.circuit && typeof obj.circuit === "object" ? obj.circuit as Record<string, unknown> : {};
  const webhooks = Array.isArray(obj.webhooks) ? obj.webhooks as AppConfig["webhooks"] : [];
  const cfg: AppConfig = {
    listen: { host, port },
    dataDir,
    dbPath,
    logPath,
    killFile,
    timezone: optString(obj.timezone) ?? "UTC",
    allowPrivateUpstreams: optBool(obj.allowPrivateUpstreams, false),
    allowPrivateWebhooks: optBool(obj.allowPrivateWebhooks, false),
    providers,
    customUpstreams,
    budgets,
    rateLimits: {
      requestsPerMinute: typeof rate.requestsPerMinute === "number" ? rate.requestsPerMinute : base.rateLimits.requestsPerMinute,
      microUsdPerMinute: strOrNull(rate.microUsdPerMinute, base.rateLimits.microUsdPerMinute) ?? null,
    },
    spike: {
      enabled: optBool(spike.enabled, true),
      shortWindowSeconds: typeof spike.shortWindowSeconds === "number" ? spike.shortWindowSeconds : 60,
      baselineWindowSeconds: typeof spike.baselineWindowSeconds === "number" ? spike.baselineWindowSeconds : 600,
      multiplier: typeof spike.multiplier === "number" ? spike.multiplier : 5,
    },
    loop: {
      enabled: optBool(loop.enabled, true),
      windowSeconds: typeof loop.windowSeconds === "number" ? loop.windowSeconds : 30,
      threshold: typeof loop.threshold === "number" ? loop.threshold : 8,
    },
    models: {
      allow: Array.isArray(models.allow) ? models.allow as string[] : [],
      deny: Array.isArray(models.deny) ? models.deny as string[] : [],
    },
    circuit: {
      halfOpenAfterMs: typeof circuit.halfOpenAfterMs === "number" ? circuit.halfOpenAfterMs : 0,
      halfOpenMaxProbes: typeof circuit.halfOpenMaxProbes === "number" ? circuit.halfOpenMaxProbes : 1,
    },
    webhooks,
    pricingFile,
    bodyLimitBytes: typeof obj.bodyLimitBytes === "number" && obj.bodyLimitBytes > 0 ? obj.bodyLimitBytes : base.bodyLimitBytes,
  };
  return cfg;
}

export function loadConfigFile(configPath: string, overrides: PathOverrides, cwd?: string): AppConfig {
  if (!existsSync(configPath)) {
    throw new ConfigError("config file not found: " + configPath);
  }
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    throw new ConfigError("failed to read config file");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError("config file is not valid JSON");
  }
  return parseConfig(raw, overrides, cwd);
}

export function writeExampleConfig(configPath: string, cfg?: AppConfig): void {
  ensureDir(path.dirname(configPath));
  const source = cfg ?? defaultConfig(path.dirname(configPath));
  const serializable = {
    ...source,
    dataDir: source.dataDir,
    dbPath: source.dbPath,
    logPath: source.logPath,
    killFile: source.killFile,
  };
  writeFileSync(configPath, JSON.stringify(serializable, null, 2) + "\n", "utf8");
}

export function collectAllowedHosts(cfg: AppConfig): string[] {
  const hosts = new Set<string>();
  for (const prov of Object.values(cfg.providers)) {
    try {
      hosts.add(new URL(prov.baseUrl).hostname.toLowerCase());
    } catch {
      // invalid provider URL is rejected later
    }
  }
  for (const custom of cfg.customUpstreams) {
    try {
      hosts.add(new URL(custom.baseUrl).hostname.toLowerCase());
    } catch {
      // skip
    }
    for (const h of custom.hosts ?? []) {
      hosts.add(h.toLowerCase());
    }
  }
  return [...hosts];
}
