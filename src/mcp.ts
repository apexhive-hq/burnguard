import { estimateCost, loadPriceTable } from "./pricing.js";
import type { AppConfig } from "./types.js";
import { Ledger } from "./ledger.js";
import { remainingBudgets, readCircuitStatus } from "./circuit.js";
import { parseMicroUsd, formatUsd } from "./money.js";
import type { SafeLogger } from "./log.js";
import { VERSION, PRODUCT } from "./version.js";

interface JsonRpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

const TOOLS = [
  {
    name: "burnguard_status",
    description: "Return the current BurnGuard circuit state, kill-file status, and recent spend windows.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "burnguard_remaining_budget",
    description: "Return remaining budget for the global window and optional provider, model, project, agent, or conversation identifiers.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string" },
        model: { type: "string" },
        project_id: { type: "string" },
        agent_id: { type: "string" },
        conversation_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "burnguard_record_usage",
    description: "Record a usage event for a call that did not pass through the local gateway. Do not send prompts or API keys.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string" },
        model: { type: "string" },
        prompt_tokens: { type: "integer" },
        completion_tokens: { type: "integer" },
        total_tokens: { type: "integer" },
        cost_micro_usd: { type: "string" },
        project_id: { type: "string" },
        agent_id: { type: "string" },
        conversation_id: { type: "string" },
        route: { type: "string" },
        request_id: { type: "string" },
      },
      required: ["provider", "model"],
      additionalProperties: false,
    },
  },
];

function ok(id: string | number | null | undefined, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result });
}

function err(id: string | number | null | undefined, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function textResult(obj: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

export function handleMcpMessage(raw: JsonRpc, cfg: AppConfig, ledger: Ledger): string | null {
  const method = raw.method ?? "";
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }
  if (method === "initialize") {
    return ok(raw.id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: PRODUCT, version: VERSION },
    });
  }
  if (method === "ping") {
    return ok(raw.id, {});
  }
  if (method === "tools/list") {
    return ok(raw.id, { tools: TOOLS });
  }
  if (method === "tools/call") {
    const params = (raw.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    const name = params.name ?? "";
    const args = params.arguments ?? {};
    if (name === "burnguard_status") {
      const status = readCircuitStatus(ledger, cfg);
      const remaining = remainingBudgets(ledger, cfg, { nowMs: Date.now(), provider: "openai", model: "default", estimatedCostMicroUsd: 0n, estimatedTokens: 0 });
      return ok(raw.id, textResult({
        state: status.state,
        reason: status.reason,
        killFilePresent: status.killFilePresent,
        openedAtMs: status.openedAtMs,
        remaining: remaining.map((row) => ({
          dimension: row.dimension,
          key: row.key,
          window: row.window,
          spentMicroUsd: row.spentMicroUsd.toString(),
          remainingMicroUsd: row.remainingMicroUsd === null ? null : row.remainingMicroUsd.toString(),
          limitMicroUsd: row.limitMicroUsd === null ? null : row.limitMicroUsd.toString(),
          spentUsd: formatUsd(row.spentMicroUsd),
        })),
      }));
    }
    if (name === "burnguard_remaining_budget") {
      const remaining = remainingBudgets(ledger, cfg, {
        nowMs: Date.now(),
        provider: String(args.provider ?? "openai"),
        model: String(args.model ?? "default"),
        projectId: args.project_id ? String(args.project_id) : undefined,
        agentId: args.agent_id ? String(args.agent_id) : undefined,
        conversationId: args.conversation_id ? String(args.conversation_id) : undefined,
        estimatedCostMicroUsd: 0n,
        estimatedTokens: 0,
      });
      return ok(raw.id, textResult(remaining.map((row) => ({
        dimension: row.dimension,
        key: row.key,
        window: row.window,
        spentMicroUsd: row.spentMicroUsd.toString(),
        remainingMicroUsd: row.remainingMicroUsd === null ? null : row.remainingMicroUsd.toString(),
        limitMicroUsd: row.limitMicroUsd === null ? null : row.limitMicroUsd.toString(),
        spentTokens: row.spentTokens.toString(),
        remainingTokens: row.remainingTokens === null ? null : row.remainingTokens.toString(),
      }))));
    }
    if (name === "burnguard_record_usage") {
      const provider = String(args.provider ?? "");
      const model = String(args.model ?? "");
      if (!provider || !model) {
        return err(raw.id, -32602, "provider and model are required");
      }
      const prompt = Number(args.prompt_tokens ?? 0) || 0;
      const completion = Number(args.completion_tokens ?? 0) || 0;
      const total = Number(args.total_tokens ?? prompt + completion) || prompt + completion;
      const table = loadPriceTable(cfg.pricingFile || undefined);
      const cost = args.cost_micro_usd !== undefined ? parseMicroUsd(String(args.cost_micro_usd)) : estimateCost(table, model, prompt, completion, false);
      ledger.recordUsage({
        tsMs: Date.now(),
        provider,
        model,
        projectId: args.project_id ? String(args.project_id) : undefined,
        agentId: args.agent_id ? String(args.agent_id) : undefined,
        conversationId: args.conversation_id ? String(args.conversation_id) : undefined,
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: total,
        costMicroUsd: cost,
        requestId: args.request_id ? String(args.request_id) : undefined,
        route: args.route ? String(args.route) : "mcp:record_usage",
        result: "ok",
      });
      return ok(raw.id, textResult({ recorded: true, costMicroUsd: cost.toString(), costUsd: formatUsd(cost) }));
    }
    return err(raw.id, -32601, "unknown tool");
  }
  return err(raw.id, -32601, "method not found");
}

function writeFrame(stream: NodeJS.WritableStream, payload: string): void {
  const buf = Buffer.from(payload, "utf8");
  stream.write("Content-Length: " + String(buf.length) + "\r\n\r\n");
  stream.write(buf);
}

export async function runMcpStdio(cfg: AppConfig, ledger: Ledger, _log: SafeLogger): Promise<void> {
  const stdin = process.stdin;
  stdin.setEncoding("utf8");
  let buffer = "";
  stdin.on("data", (chunk: string | Buffer) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        const header = buffer.slice(0, headerEnd);
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        if (!match) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) {
            return;
          }
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) {
            continue;
          }
          try {
            const msg = JSON.parse(line) as JsonRpc;
            const out = handleMcpMessage(msg, cfg, ledger);
            if (out) {
              writeFrame(process.stdout, out);
            }
          } catch {
            writeFrame(process.stdout, err(null, -32700, "parse error"));
          }
          continue;
        }
        const length = Number(match[1]);
        const start = headerEnd + 4;
        if (buffer.length < start + length) {
          return;
        }
        const body = buffer.slice(start, start + length);
        buffer = buffer.slice(start + length);
        try {
          const msg = JSON.parse(body) as JsonRpc;
          const out = handleMcpMessage(msg, cfg, ledger);
          if (out) {
            writeFrame(process.stdout, out);
          }
        } catch {
          writeFrame(process.stdout, err(null, -32700, "parse error"));
        }
        continue;
      }
      const nl = buffer.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) {
        continue;
      }
      try {
        const msg = JSON.parse(line) as JsonRpc;
        const out = handleMcpMessage(msg, cfg, ledger);
        if (out) {
          writeFrame(process.stdout, out);
        }
      } catch {
        writeFrame(process.stdout, err(null, -32700, "parse error"));
      }
    }
  });
  await new Promise<void>((resolve) => {
    stdin.on("end", () => resolve());
    stdin.on("close", () => resolve());
  });
}
