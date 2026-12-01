import { maybeCostToMicro } from "./money.js";

export type RouteKind = "openai-chat" | "openai-completions" | "openai-responses" | "openai-embeddings" | "anthropic-messages" | "gemini" | "generic";

export interface ParsedUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicroUsd: bigint | null;
}

function num(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) {
      return Math.trunc(n);
    }
  }
  return 0;
}

function fromOpenaiUsage(usage: Record<string, unknown> | undefined): ParsedUsage | null {
  if (!usage) {
    return null;
  }
  const prompt = num(usage.prompt_tokens ?? usage.input_tokens);
  const completion = num(usage.completion_tokens ?? usage.output_tokens);
  const total = num(usage.total_tokens) || prompt + completion;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total, costMicroUsd: maybeCostToMicro(usage.cost ?? usage.total_cost) };
}

function fromAnthropic(obj: Record<string, unknown>): ParsedUsage | null {
  const usage = (obj.usage ?? (obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>).usage : undefined)) as Record<string, unknown> | undefined;
  if (!usage) {
    return null;
  }
  const prompt = num(usage.input_tokens);
  const completion = num(usage.output_tokens);
  return { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion, costMicroUsd: maybeCostToMicro(usage.cost) };
}

function fromGemini(obj: Record<string, unknown>): ParsedUsage | null {
  const usage = (obj.usageMetadata ?? obj.usage_metadata) as Record<string, unknown> | undefined;
  if (!usage) {
    return null;
  }
  const prompt = num(usage.promptTokenCount ?? usage.prompt_token_count);
  const completion = num(usage.candidatesTokenCount ?? usage.candidates_token_count);
  const total = num(usage.totalTokenCount ?? usage.total_token_count) || prompt + completion;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total, costMicroUsd: maybeCostToMicro(usage.cost) };
}

export function parseUsageFromJson(kind: RouteKind, raw: unknown): ParsedUsage | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (kind === "anthropic-messages") {
    return fromAnthropic(obj);
  }
  if (kind === "gemini") {
    return fromGemini(obj);
  }
  if (kind.startsWith("openai") || kind === "generic") {
    const direct = fromOpenaiUsage(obj.usage as Record<string, unknown> | undefined);
    if (direct) {
      return direct;
    }
    return fromGemini(obj);
  }
  return fromOpenaiUsage(obj.usage as Record<string, unknown> | undefined);
}

export function parseUsageFromSse(kind: RouteKind, text: string): ParsedUsage | null {
  let found: ParsedUsage | null = null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:") && !trimmed.startsWith("{ ") && !trimmed.startsWith("{")) {
      continue;
    }
    const payload = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
    if (!payload || payload === "[DONE]") {
      continue;
    }
    try {
      const parsed = JSON.parse(payload) as unknown;
      const usage = parseUsageFromJson(kind, parsed);
      if (usage && (usage.totalTokens > 0 || usage.costMicroUsd !== null)) {
        found = usage;
      }
    } catch {
      // ignore incomplete SSE chunks
    }
  }
  return found;
}

export function estimateTokensFromBytes(bytes: number): number {
  return Math.max(1, Math.floor(Math.max(0, bytes) / 4));
}
