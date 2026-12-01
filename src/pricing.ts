import { readFileSync } from "node:fs";
import { parseMicroUsd, tokenCost } from "./money.js";

export interface ModelPrice {
  prompt: bigint;
  completion: bigint;
}

export interface PriceTable {
  models: Record<string, ModelPrice>;
  genericRequestMicroUsd: bigint;
}

export const BUILTIN_PRICES: PriceTable = {
  models: {
    "gpt-4o": { prompt: 2_500_000n, completion: 10_000_000n },
    "gpt-4o-mini": { prompt: 150_000n, completion: 600_000n },
    "gpt-4.1": { prompt: 2_000_000n, completion: 8_000_000n },
    "o4-mini": { prompt: 1_100_000n, completion: 4_400_000n },
    "claude-sonnet-4-5": { prompt: 3_000_000n, completion: 15_000_000n },
    "claude-3-5-haiku-latest": { prompt: 800_000n, completion: 4_000_000n },
    "claude-3-5-sonnet-latest": { prompt: 3_000_000n, completion: 15_000_000n },
    "gemini-2.5-pro": { prompt: 1_250_000n, completion: 10_000_000n },
    "gemini-2.5-flash": { prompt: 300_000n, completion: 2_500_000n },
    "gemini-1.5-flash": { prompt: 75_000n, completion: 300_000n },
    "llama-3.3-70b-versatile": { prompt: 590_000n, completion: 790_000n },
    "default": { prompt: 1_000_000n, completion: 3_000_000n },
    "embedding-default": { prompt: 100_000n, completion: 0n },
  },
  genericRequestMicroUsd: 1000n,
};

export function loadPriceTable(filePath?: string | null): PriceTable {
  if (!filePath) {
    return cloneTable(BUILTIN_PRICES);
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return cloneTable(BUILTIN_PRICES);
  }
  const parsed = JSON.parse(raw) as {
    models?: Record<string, { prompt?: string | number; completion?: string | number }>;
    genericRequestMicroUsd?: string | number;
  };
  const models: Record<string, ModelPrice> = { ...cloneTable(BUILTIN_PRICES).models };
  if (parsed.models) {
    for (const [name, price] of Object.entries(parsed.models)) {
      models[name] = {
        prompt: parseMicroUsd(price.prompt ?? 0),
        completion: parseMicroUsd(price.completion ?? 0),
      };
    }
  }
  const generic = parsed.genericRequestMicroUsd === undefined
    ? BUILTIN_PRICES.genericRequestMicroUsd
    : parseMicroUsd(parsed.genericRequestMicroUsd);
  return { models, genericRequestMicroUsd: generic };
}

export function cloneTable(table: PriceTable): PriceTable {
  const models: Record<string, ModelPrice> = {};
  for (const [k, v] of Object.entries(table.models)) {
    models[k] = { prompt: v.prompt, completion: v.completion };
  }
  return { models, genericRequestMicroUsd: table.genericRequestMicroUsd };
}

export function priceForModel(table: PriceTable, model: string, isEmbedding: boolean): ModelPrice {
  const exact = table.models[model];
  if (exact) {
    return exact;
  }
  const lower = model.toLowerCase();
  for (const [k, v] of Object.entries(table.models)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  if (isEmbedding && table.models["embedding-default"]) {
    return table.models["embedding-default"];
  }
  return table.models["default"] ?? { prompt: 1_000_000n, completion: 3_000_000n };
}

export function estimateCost(table: PriceTable, model: string, promptTokens: number, completionTokens: number, isEmbedding: boolean): bigint {
  const price = priceForModel(table, model, isEmbedding);
  const prompt = tokenCost(BigInt(Math.max(0, promptTokens)), price.prompt);
  const completion = tokenCost(BigInt(Math.max(0, completionTokens)), price.completion);
  return prompt + completion;
}

export function validatePriceTable(table: PriceTable): string[] {
  const errors: string[] = [];
  if (table.genericRequestMicroUsd < 0n) {
    errors.push("genericRequestMicroUsd must be >= 0");
  }
  for (const [name, price] of Object.entries(table.models)) {
    if (price.prompt < 0n || price.completion < 0n) {
      errors.push("negative price for model " + name);
    }
  }
  return errors;
}
