import { DatabaseSync } from "node:sqlite";
import type { BudgetDimension, BudgetWindow, CircuitState, UsageRecord } from "./types.js";
import { parseMicroUsd } from "./money.js";

export interface CircuitRow {
  state: CircuitState;
  reason: string | null;
  openedAtMs: number | null;
  trippedBy: string | null;
}

export interface BudgetRow {
  dimension: BudgetDimension;
  key: string;
  window: BudgetWindow;
  limitMicroUsd: bigint | null;
  limitTokens: bigint | null;
}

export interface UsageFilter {
  sinceMs?: number;
  untilMs?: number;
  provider?: string;
  model?: string;
  projectId?: string;
  agentId?: string;
  conversationId?: string;
  result?: string;
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerError";
  }
}

function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    second: "2-digit",
  });
  const map: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute ?? "0"),
    second: Number(map.second ?? "0"),
  };
}

export function windowStartMs(window: BudgetWindow, nowMs: number, timeZone: string): number {
  if (window === "total" || window === "conversation") {
    return 0;
  }
  if (timeZone === "UTC" || timeZone === "Etc/UTC" || timeZone === "Z") {
    const d = new Date(nowMs);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    const day = d.getUTCDate();
    const h = d.getUTCHours();
    if (window === "hourly") {
      return Date.UTC(y, m, day, h);
    }
    if (window === "daily") {
      return Date.UTC(y, m, day);
    }
    return Date.UTC(y, m, 1);
  }
  const p = zonedParts(nowMs, timeZone);
  let year = p.year;
  let month = p.month;
  let day = p.day;
  let hour = p.hour;
  if (window === "daily") {
    hour = 0;
  }
  if (window === "monthly") {
    day = 1;
    hour = 0;
  }
  let guess = Date.UTC(year, month - 1, day, hour);
  for (let i = 0; i < 36; i++) {
    const cur = zonedParts(guess, timeZone);
    const deltaHours = (year - cur.year) * 8760 + (month - cur.month) * 720 + (day - cur.day) * 24 + (hour - cur.hour);
    if (deltaHours === 0) {
      return guess - cur.minute * 60_000 - cur.second * 1000 - (guess % 1000);
    }
    guess += deltaHours * 3_600_000;
  }
  return guess;
}

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    try {
      this.db = new DatabaseSync(dbPath);
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA foreign_keys = ON");
      this.migrate();
    } catch (err) {
      throw new LedgerError("failed to open or migrate ledger");
    }
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS usage (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT," +
      "ts_ms INTEGER NOT NULL," +
      "provider TEXT NOT NULL," +
      "model TEXT NOT NULL," +
      "project_id TEXT," +
      "agent_id TEXT," +
      "conversation_id TEXT," +
      "prompt_tokens INTEGER NOT NULL DEFAULT 0," +
      "completion_tokens INTEGER NOT NULL DEFAULT 0," +
      "total_tokens INTEGER NOT NULL DEFAULT 0," +
      "cost_micro_usd TEXT NOT NULL," +
      "request_id TEXT," +
      "route TEXT," +
      "result TEXT NOT NULL," +
      "signature TEXT" +
      ");" +
      "CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts_ms);" +
      "CREATE INDEX IF NOT EXISTS idx_usage_conv ON usage(conversation_id);" +
      "CREATE INDEX IF NOT EXISTS idx_usage_sig ON usage(signature, ts_ms);" +
      "CREATE TABLE IF NOT EXISTS circuit (" +
      "id INTEGER PRIMARY KEY CHECK (id = 1)," +
      "state TEXT NOT NULL," +
      "reason TEXT," +
      "opened_at_ms INTEGER," +
      "tripped_by TEXT" +
      ");" +
      "INSERT OR IGNORE INTO circuit (id, state, reason, opened_at_ms, tripped_by) VALUES (1, 'closed', NULL, NULL, NULL);" +
      "CREATE TABLE IF NOT EXISTS budgets (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT," +
      "dimension TEXT NOT NULL," +
      "key TEXT NOT NULL," +
      "window TEXT NOT NULL," +
      "limit_micro_usd TEXT," +
      "limit_tokens TEXT," +
      "UNIQUE(dimension, key, window)" +
      ");" +
      "CREATE TABLE IF NOT EXISTS events (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT," +
      "ts_ms INTEGER NOT NULL," +
      "type TEXT NOT NULL," +
      "message TEXT NOT NULL" +
      ");"
    );
  }

  recordUsage(rec: UsageRecord): void {
    const stmt = this.db.prepare(
      "INSERT INTO usage (ts_ms, provider, model, project_id, agent_id, conversation_id, prompt_tokens, completion_tokens, total_tokens, cost_micro_usd, request_id, route, result, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    stmt.run(
      rec.tsMs,
      rec.provider,
      rec.model,
      rec.projectId ?? null,
      rec.agentId ?? null,
      rec.conversationId ?? null,
      rec.promptTokens,
      rec.completionTokens,
      rec.totalTokens,
      rec.costMicroUsd.toString(),
      rec.requestId ?? null,
      rec.route,
      rec.result,
      rec.signature ?? null,
    );
  }

  private where(filter: UsageFilter): { sql: string; params: Array<string | number | bigint | null> } {
    const clauses = ["1 = 1"];
    const params: Array<string | number | bigint | null> = [];
    if (filter.sinceMs !== undefined) {
      clauses.push("ts_ms >= ?");
      params.push(filter.sinceMs);
    }
    if (filter.untilMs !== undefined) {
      clauses.push("ts_ms < ?");
      params.push(filter.untilMs);
    }
    if (filter.provider) {
      clauses.push("provider = ?");
      params.push(filter.provider);
    }
    if (filter.model) {
      clauses.push("model = ?");
      params.push(filter.model);
    }
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.agentId) {
      clauses.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.conversationId) {
      clauses.push("conversation_id = ?");
      params.push(filter.conversationId);
    }
    if (filter.result) {
      clauses.push("result = ?");
      params.push(filter.result);
    }
    return { sql: clauses.join(" AND "), params };
  }

  sumCostMicro(filter: UsageFilter): bigint {
    const w = this.where(filter);
    const stmt = this.db.prepare("SELECT cost_micro_usd FROM usage WHERE " + w.sql);
    const rows = stmt.all(...w.params) as Array<{ cost_micro_usd: string }>;
    let total = 0n;
    for (const row of rows) {
      total += parseMicroUsd(row.cost_micro_usd);
    }
    return total;
  }

  sumTokens(filter: UsageFilter): bigint {
    const w = this.where(filter);
    const stmt = this.db.prepare("SELECT COALESCE(SUM(total_tokens), 0) AS tokens FROM usage WHERE " + w.sql);
    const row = stmt.get(...w.params) as { tokens: number } | undefined;
    return BigInt(row?.tokens ?? 0);
  }

  countRequests(filter: UsageFilter): number {
    const w = this.where(filter);
    const stmt = this.db.prepare("SELECT COUNT(*) AS n FROM usage WHERE " + w.sql);
    const row = stmt.get(...w.params) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  countSignatureSince(signature: string, sinceMs: number): number {
    const stmt = this.db.prepare("SELECT COUNT(*) AS n FROM usage WHERE signature = ? AND ts_ms >= ?");
    const row = stmt.get(signature, sinceMs) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  listUsage(filter: UsageFilter, limit = 1000): UsageRecord[] {
    const w = this.where(filter);
    const stmt = this.db.prepare("SELECT * FROM usage WHERE " + w.sql + " ORDER BY ts_ms ASC LIMIT ?");
    const rows = stmt.all(...w.params, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      tsMs: Number(row.ts_ms),
      provider: String(row.provider),
      model: String(row.model),
      projectId: row.project_id ? String(row.project_id) : undefined,
      agentId: row.agent_id ? String(row.agent_id) : undefined,
      conversationId: row.conversation_id ? String(row.conversation_id) : undefined,
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      totalTokens: Number(row.total_tokens),
      costMicroUsd: parseMicroUsd(String(row.cost_micro_usd)),
      requestId: row.request_id ? String(row.request_id) : undefined,
      route: String(row.route ?? ""),
      result: String(row.result) as UsageRecord["result"],
      signature: row.signature ? String(row.signature) : undefined,
    }));
  }

  getCircuit(): CircuitRow {
    const row = this.db.prepare("SELECT state, reason, opened_at_ms, tripped_by FROM circuit WHERE id = 1").get() as
      | { state: string; reason: string | null; opened_at_ms: number | null; tripped_by: string | null }
      | undefined;
    if (!row) {
      throw new LedgerError("circuit row missing");
    }
    const state = row.state === "open" || row.state === "half-open" ? row.state : "closed";
    return {
      state,
      reason: row.reason,
      openedAtMs: row.opened_at_ms,
      trippedBy: row.tripped_by,
    };
  }

  setCircuit(state: CircuitState, reason: string | null, trippedBy: string | null, nowMs: number): void {
    const opened = state === "closed" ? null : nowMs;
    this.db.prepare("UPDATE circuit SET state = ?, reason = ?, opened_at_ms = ?, tripped_by = ? WHERE id = 1").run(
      state,
      reason,
      opened,
      trippedBy,
    );
  }

  listBudgets(): BudgetRow[] {
    const rows = this.db.prepare("SELECT dimension, key, window, limit_micro_usd, limit_tokens FROM budgets").all() as Array<{
      dimension: string;
      key: string;
      window: string;
      limit_micro_usd: string | null;
      limit_tokens: string | null;
    }>;
    return rows.map((row) => ({
      dimension: row.dimension as BudgetDimension,
      key: row.key,
      window: row.window as BudgetWindow,
      limitMicroUsd: row.limit_micro_usd === null ? null : parseMicroUsd(row.limit_micro_usd),
      limitTokens: row.limit_tokens === null ? null : parseMicroUsd(row.limit_tokens),
    }));
  }

  setBudget(dimension: BudgetDimension, key: string, window: BudgetWindow, limitMicroUsd: bigint | null, limitTokens: bigint | null): void {
    this.db.prepare(
      "INSERT INTO budgets (dimension, key, window, limit_micro_usd, limit_tokens) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(dimension, key, window) DO UPDATE SET limit_micro_usd = excluded.limit_micro_usd, limit_tokens = excluded.limit_tokens",
    ).run(
      dimension,
      key,
      window,
      limitMicroUsd === null ? null : limitMicroUsd.toString(),
      limitTokens === null ? null : limitTokens.toString(),
    );
  }

  addEvent(type: string, message: string, nowMs: number): void {
    this.db.prepare("INSERT INTO events (ts_ms, type, message) VALUES (?, ?, ?)").run(nowMs, type, message);
  }

  rawQuery(sql: string): unknown[] {
    return this.db.prepare(sql).all();
  }
}
