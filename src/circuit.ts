import type { AppConfig, BudgetDimension, BudgetLimits, BudgetWindow, CircuitStatus, RemainingBudget, UsageRecord } from "./types.js";
import { Ledger, windowStartMs, type BudgetRow } from "./ledger.js";
import { killFilePresent } from "./killfile.js";
import { parseMicroUsd } from "./money.js";

export interface GuardContext {
  nowMs: number;
  provider: string;
  model: string;
  projectId?: string;
  agentId?: string;
  conversationId?: string;
  signature?: string;
  estimatedCostMicroUsd: bigint;
  estimatedTokens: number;
}

export interface GuardDecision {
  allow: boolean;
  reason: string;
  code: string;
  status: CircuitStatus;
  remaining: RemainingBudget[];
}

const WINDOWS: BudgetWindow[] = ["hourly", "daily", "monthly", "total", "conversation"];

function limitFrom(limits: BudgetLimits | undefined, window: BudgetWindow): { micro: bigint | null; tokens: bigint | null } {
  if (!limits) {
    return { micro: null, tokens: null };
  }
  const microKey = window === "hourly" ? limits.hourlyMicroUsd
    : window === "daily" ? limits.dailyMicroUsd
    : window === "monthly" ? limits.monthlyMicroUsd
    : window === "conversation" ? limits.conversationMicroUsd
    : limits.totalMicroUsd;
  const tokenKey = window === "hourly" ? limits.hourlyTokens
    : window === "daily" ? limits.dailyTokens
    : null;
  return {
    micro: microKey === undefined || microKey === null || microKey === "" ? null : parseMicroUsd(microKey),
    tokens: tokenKey === undefined || tokenKey === null || tokenKey === "" ? null : parseMicroUsd(tokenKey),
  };
}

function dbLimit(rows: BudgetRow[], dimension: BudgetDimension, key: string, window: BudgetWindow): BudgetRow | undefined {
  return rows.find((row) => row.dimension === dimension && row.key === key && row.window === window);
}

function filterFor(dimension: BudgetDimension, ctx: GuardContext, sinceMs: number): {
  sinceMs: number;
  provider?: string;
  model?: string;
  projectId?: string;
  agentId?: string;
  conversationId?: string;
  result?: string;
 } {
  const base = { sinceMs, result: "ok" };
  if (dimension === "provider") {
    return { ...base, provider: ctx.provider };
  }
  if (dimension === "model") {
    return { ...base, model: ctx.model };
  }
  if (dimension === "project" && ctx.projectId) {
    return { ...base, projectId: ctx.projectId };
  }
  if (dimension === "agent" && ctx.agentId) {
    return { ...base, agentId: ctx.agentId };
  }
  if (dimension === "conversation" && ctx.conversationId) {
    return { sinceMs: 0, conversationId: ctx.conversationId, result: "ok" };
  }
  return base;
}

export function collectBudgetTargets(cfg: AppConfig, ctx: GuardContext): Array<{ dimension: BudgetDimension; key: string; limits?: BudgetLimits }> {
  const targets: Array<{ dimension: BudgetDimension; key: string; limits?: BudgetLimits }> = [
    { dimension: "global", key: "*", limits: cfg.budgets.global },
    { dimension: "provider", key: ctx.provider, limits: cfg.budgets.provider?.[ctx.provider] },
    { dimension: "model", key: ctx.model, limits: cfg.budgets.model?.[ctx.model] },
  ];
  if (ctx.projectId) {
    targets.push({ dimension: "project", key: ctx.projectId, limits: cfg.budgets.project?.[ctx.projectId] });
  }
  if (ctx.agentId) {
    targets.push({ dimension: "agent", key: ctx.agentId, limits: cfg.budgets.agent?.[ctx.agentId] });
  }
  if (ctx.conversationId) {
    targets.push({ dimension: "conversation", key: ctx.conversationId, limits: cfg.budgets.conversation?.[ctx.conversationId] ?? cfg.budgets.global });
  }
  return targets;
}

export function remainingBudgets(ledger: Ledger, cfg: AppConfig, ctx: GuardContext): RemainingBudget[] {
  const rows = ledger.listBudgets();
  const out: RemainingBudget[] = [];
  for (const target of collectBudgetTargets(cfg, ctx)) {
    for (const window of WINDOWS) {
      if (window === "conversation" && target.dimension !== "conversation" && target.dimension !== "global") {
        continue;
      }
      if (window === "conversation" && !ctx.conversationId) {
        continue;
      }
      const fromCfg = window === "conversation" && target.dimension === "conversation"
        ? limitFrom(target.limits, "conversation")
        : (window === "conversation" ? limitFrom(cfg.budgets.global, "conversation") : limitFrom(target.limits, window));
      const override = dbLimit(rows, target.dimension, target.key, window);
      const micro = override && override.limitMicroUsd !== undefined ? override.limitMicroUsd : fromCfg.micro;
      const tokens = override && override.limitTokens !== undefined ? override.limitTokens : fromCfg.tokens;
      if (micro === null && tokens === null) {
        continue;
      }
      const sinceMs = windowStartMs(window, ctx.nowMs, cfg.timezone);
      const filter = filterFor(target.dimension === "conversation" || window === "conversation" ? "conversation" : target.dimension, ctx, sinceMs);
      const spentMicro = ledger.sumCostMicro(filter);
      const spentTokens = ledger.sumTokens(filter);
      out.push({
        dimension: window === "conversation" ? "conversation" : target.dimension,
        key: window === "conversation" ? (ctx.conversationId ?? target.key) : target.key,
        window,
        limitMicroUsd: micro,
        spentMicroUsd: spentMicro,
        remainingMicroUsd: micro === null ? null : (micro > spentMicro ? micro - spentMicro : 0n),
        limitTokens: tokens,
        spentTokens,
        remainingTokens: tokens === null ? null : (tokens > spentTokens ? tokens - spentTokens : 0n),
      });
    }
  }
  return out;
}

export function readCircuitStatus(ledger: Ledger, cfg: AppConfig): CircuitStatus {
  const row = ledger.getCircuit();
  const kill = killFilePresent(cfg.killFile);
  if (kill) {
    return { state: "open", reason: "kill_file", openedAtMs: row.openedAtMs ?? Date.now(), trippedBy: "kill_file", killFilePresent: true };
  }
  return { ...row, killFilePresent: false };
}

export function tripCircuit(ledger: Ledger, reason: string, trippedBy: string, nowMs: number): CircuitStatus {
  ledger.setCircuit("open", reason, trippedBy, nowMs);
  ledger.addEvent("circuit_open", reason, nowMs);
  const row = ledger.getCircuit();
  return { ...row, killFilePresent: false };
}

export function resetCircuit(ledger: Ledger, nowMs: number, cfg: AppConfig): CircuitStatus {
  if (killFilePresent(cfg.killFile)) {
    const row = ledger.getCircuit();
    return { state: "open", reason: "kill_file", openedAtMs: row.openedAtMs ?? nowMs, trippedBy: "kill_file", killFilePresent: true };
  }
  ledger.setCircuit("closed", null, null, nowMs);
  ledger.addEvent("circuit_reset", "manual reset", nowMs);
  return { ...ledger.getCircuit(), killFilePresent: false };
}

export function evaluateGuard(ledger: Ledger, cfg: AppConfig, ctx: GuardContext): GuardDecision {
  try {
    return evaluateGuardInner(ledger, cfg, ctx);
  } catch {
    const status: CircuitStatus = {
      state: "open",
      reason: "fail_closed",
      openedAtMs: ctx.nowMs,
      trippedBy: "system",
      killFilePresent: killFilePresent(cfg.killFile),
    };
    return { allow: false, reason: "ledger or config evaluation failed; failing closed", code: "fail_closed", status, remaining: [] };
  }
}

function evaluateGuardInner(ledger: Ledger, cfg: AppConfig, ctx: GuardContext): GuardDecision {
  const remaining = remainingBudgets(ledger, cfg, ctx);
  if (killFilePresent(cfg.killFile)) {
    const status = readCircuitStatus(ledger, cfg);
    if (ledger.getCircuit().state !== "open" || ledger.getCircuit().reason !== "kill_file") {
      tripCircuit(ledger, "kill_file", "kill_file", ctx.nowMs);
    }
    return { allow: false, reason: "kill file present", code: "kill_file", status, remaining };
  }
  const model = ctx.model;
  if (cfg.models.deny.some((m) => m.toLowerCase() === model.toLowerCase())) {
    const status = tripCircuit(ledger, "model_denied", "model_policy", ctx.nowMs);
    return { allow: false, reason: "model is on the deny list", code: "model_denied", status: { ...status, killFilePresent: false }, remaining };
  }
  if (cfg.models.allow.length > 0 && !cfg.models.allow.some((m) => m.toLowerCase() === model.toLowerCase())) {
    const status = tripCircuit(ledger, "model_not_allowed", "model_policy", ctx.nowMs);
    return { allow: false, reason: "model is not on the allow list", code: "model_not_allowed", status: { ...status, killFilePresent: false }, remaining };
  }
  const current = readCircuitStatus(ledger, cfg);
  if (current.state === "open") {
    if (cfg.circuit.halfOpenAfterMs > 0 && current.openedAtMs !== null && ctx.nowMs - current.openedAtMs >= cfg.circuit.halfOpenAfterMs) {
      ledger.setCircuit("half-open", current.reason, current.trippedBy, ctx.nowMs);
    } else {
      return { allow: false, reason: current.reason ?? "circuit is open", code: "circuit_open", status: current, remaining };
    }
  }
  if (ledger.getCircuit().state === "half-open") {
    const since = ledger.getCircuit().openedAtMs ?? ctx.nowMs;
    const probes = ledger.countRequests({ sinceMs: since, result: "ok" });
    if (probes >= cfg.circuit.halfOpenMaxProbes) {
      return { allow: false, reason: "half-open probe budget exhausted", code: "circuit_open", status: readCircuitStatus(ledger, cfg), remaining };
    }
  }
  for (const row of remaining) {
    const conversationOnly = row.window === "conversation" || row.dimension === "conversation";
    if (row.limitMicroUsd !== null && row.spentMicroUsd + ctx.estimatedCostMicroUsd > row.limitMicroUsd) {
      const status = conversationOnly ? readCircuitStatus(ledger, cfg) : tripCircuit(ledger, "budget_exceeded:" + row.dimension + "/" + row.window, "budget", ctx.nowMs);
      return { allow: false, reason: "budget exceeded for " + row.dimension + " " + row.window, code: "budget_exceeded", status: { ...status, killFilePresent: status.killFilePresent }, remaining };
    }
    if (row.limitTokens !== null && row.spentTokens + BigInt(ctx.estimatedTokens) > row.limitTokens) {
      const status = conversationOnly ? readCircuitStatus(ledger, cfg) : tripCircuit(ledger, "token_budget_exceeded:" + row.dimension + "/" + row.window, "budget", ctx.nowMs);
      return { allow: false, reason: "token budget exceeded for " + row.dimension + " " + row.window, code: "token_budget_exceeded", status: { ...status, killFilePresent: status.killFilePresent }, remaining };
    }
  }
  const minuteAgo = ctx.nowMs - 60_000;
  if (cfg.rateLimits.requestsPerMinute && cfg.rateLimits.requestsPerMinute > 0) {
    const n = ledger.countRequests({ sinceMs: minuteAgo, result: "ok" });
    if (n + 1 > cfg.rateLimits.requestsPerMinute) {
      const status = tripCircuit(ledger, "rate_requests_per_minute", "rate", ctx.nowMs);
      return { allow: false, reason: "request rate limit exceeded", code: "rate_limited", status: { ...status, killFilePresent: false }, remaining };
    }
  }
  if (cfg.rateLimits.microUsdPerMinute) {
    const cap = parseMicroUsd(cfg.rateLimits.microUsdPerMinute);
    const spent = ledger.sumCostMicro({ sinceMs: minuteAgo, result: "ok" });
    if (spent + ctx.estimatedCostMicroUsd > cap) {
      const status = tripCircuit(ledger, "rate_micro_usd_per_minute", "rate", ctx.nowMs);
      return { allow: false, reason: "spend rate limit exceeded", code: "rate_limited", status: { ...status, killFilePresent: false }, remaining };
    }
  }
  if (cfg.spike.enabled && cfg.spike.multiplier > 0 && cfg.spike.shortWindowSeconds > 0) {
    const shortSince = ctx.nowMs - cfg.spike.shortWindowSeconds * 1000;
    const baseSince = ctx.nowMs - cfg.spike.baselineWindowSeconds * 1000;
    const shortSpend = ledger.sumCostMicro({ sinceMs: shortSince, result: "ok" }) + ctx.estimatedCostMicroUsd;
    const baselineSpend = ledger.sumCostMicro({ sinceMs: baseSince, untilMs: shortSince, result: "ok" });
    const baselineWindows = Math.max(1, Math.floor(cfg.spike.baselineWindowSeconds / cfg.spike.shortWindowSeconds));
    const baselineAvg = baselineSpend / BigInt(baselineWindows);
    if (baselineAvg > 0n && shortSpend > baselineAvg * BigInt(Math.trunc(cfg.spike.multiplier))) {
      const status = tripCircuit(ledger, "spend_spike", "spike", ctx.nowMs);
      return { allow: false, reason: "short-window spend exceeded trailing baseline", code: "spend_spike", status: { ...status, killFilePresent: false }, remaining };
    }
  }
  if (cfg.loop.enabled && ctx.signature && cfg.loop.threshold > 0) {
    const since = ctx.nowMs - cfg.loop.windowSeconds * 1000;
    const n = ledger.countSignatureSince(ctx.signature, since);
    if (n + 1 > cfg.loop.threshold) {
      const status = tripCircuit(ledger, "loop_detected", "loop", ctx.nowMs);
      return { allow: false, reason: "repeated request signature exceeded loop threshold", code: "loop_detected", status: { ...status, killFilePresent: false }, remaining };
    }
  }
  return { allow: true, reason: "ok", code: "ok", status: readCircuitStatus(ledger, cfg), remaining };
}
