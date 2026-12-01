import http from "node:http";
import https from "node:https";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AppConfig } from "./types.js";
import { Ledger } from "./ledger.js";
import { evaluateGuard, remainingBudgets, readCircuitStatus } from "./circuit.js";
import { collectAllowedHosts } from "./config.js";
import { assertSafeUrl, SsrfError } from "./ssrf.js";
import { estimateCost, loadPriceTable, type PriceTable } from "./pricing.js";
import { formatUsd } from "./money.js";
import { isSecretHeader, redactString, safeErrorMessage } from "./redactor.js";
import { SafeLogger } from "./log.js";
import { notifyCircuitOpen } from "./webhook.js";
import { estimateTokensFromBytes, parseUsageFromJson, parseUsageFromSse, type RouteKind } from "./usage.js";

export interface Gateway {
  server: http.Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

const PASSTHROUGH = new Set([
  "authorization", "x-api-key", "api-key", "x-goog-api-key",
  "anthropic-api-key", "anthropic-version", "anthropic-beta",
  "openai-organization", "openai-beta", "x-request-id",
  "content-type", "accept",
]);

function hdr(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  if (Array.isArray(v)) {
    return v[0];
  }
  return v;
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buf.length,
    "cache-control": "no-store",
  });
  res.end(buf);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("request body too large"), { code: "PAYLOAD_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function joinUrl(baseUrl: string, pathAndQuery: string): string {
  const base = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const rel = pathAndQuery.startsWith("/") ? pathAndQuery.slice(1) : pathAndQuery;
  return new URL(rel, base).toString();
}

function extractModel(pathname: string, body: Record<string, unknown>, provider: string): string {
  if (typeof body.model === "string" && body.model) {
    return body.model;
  }
  const marker = "/models/";
  const idx = pathname.indexOf(marker);
  if (idx >= 0) {
    const rest = pathname.slice(idx + marker.length);
    const name = rest.split(":")[0] ?? rest;
    if (name) {
      return decodeURIComponent(name);
    }
  }
  return provider === "google" ? "gemini-2.5-flash" : "unknown";
}

function extractMeta(req: http.IncomingMessage, body: Record<string, unknown>): { conversationId?: string; projectId?: string; agentId?: string } {
  const conversationId = hdr(req, "x-burnguard-conversation-id")
    ?? (typeof body.conversation_id === "string" ? body.conversation_id : undefined)
    ?? (typeof body.thread_id === "string" ? body.thread_id : undefined);
  const projectId = hdr(req, "x-burnguard-project-id")
    ?? (typeof body.project_id === "string" ? body.project_id : undefined);
  const agentId = hdr(req, "x-burnguard-agent-id")
    ?? (typeof body.agent_id === "string" ? body.agent_id : undefined);
  return { conversationId, projectId, agentId };
}

function shortSignature(model: string, route: string, body: Buffer): string {
  const bucket = String(Math.floor(body.length / 256));
  const digest = createHash("sha256").update(model).update("|").update(route).update("|").update(bucket).update("|").update(body).digest("hex");
  return digest.slice(0, 16);
}

interface ResolvedRoute {
  provider: string;
  baseUrl: string;
  pathAndQuery: string;
  kind: RouteKind;
}

function resolveRoute(req: http.IncomingMessage, url: URL, cfg: AppConfig): ResolvedRoute | { error: string } {
  const pathname = url.pathname;
  const search = url.search;
  const forced = hdr(req, "x-burnguard-provider");
  if (pathname.startsWith("/generic/")) {
    const rest = pathname.slice("/generic/".length);
    const slash = rest.indexOf("/");
    const name = slash === -1 ? rest : rest.slice(0, slash);
    const tail = slash === -1 ? "/" : rest.slice(slash);
    const custom = cfg.customUpstreams.find((c) => c.name === name);
    const providerCfg = cfg.providers[name];
    const baseUrl = custom?.baseUrl ?? providerCfg?.baseUrl;
    if (!name || !baseUrl) {
      return { error: "unknown generic upstream" };
    }
    return { provider: name, baseUrl, pathAndQuery: tail + search, kind: "generic" };
  }
  if (pathname.includes("generateContent") || pathname.startsWith("/v1beta/") || pathname.startsWith("/v1/models/")) {
    const provider = forced ?? "google";
    const baseUrl = cfg.providers[provider]?.baseUrl;
    if (!baseUrl) {
      return { error: "unknown provider" };
    }
    return { provider, baseUrl, pathAndQuery: pathname + search, kind: "gemini" };
  }
  if (pathname === "/v1/messages" || pathname === "/v1/messages/") {
    const provider = forced ?? "anthropic";
    const baseUrl = cfg.providers[provider]?.baseUrl;
    if (!baseUrl) {
      return { error: "unknown provider" };
    }
    return { provider, baseUrl, pathAndQuery: pathname + search, kind: "anthropic-messages" };
  }
  const kind: RouteKind = pathname.startsWith("/v1/embeddings") ? "openai-embeddings"
    : pathname.startsWith("/v1/responses") ? "openai-responses"
    : pathname.startsWith("/v1/completions") ? "openai-completions"
    : "openai-chat";
  if (pathname.startsWith("/v1/chat/completions") || pathname.startsWith("/v1/completions") || pathname.startsWith("/v1/responses") || pathname.startsWith("/v1/embeddings")) {
    const provider = forced ?? "openai";
    const baseUrl = cfg.providers[provider]?.baseUrl;
    if (!baseUrl) {
      return { error: "unknown provider" };
    }
    return { provider, baseUrl, pathAndQuery: pathname + search, kind };
  }
  return { error: "unsupported route" };
}

function circuitPayload(decision: { reason: string; code: string; remaining: ReturnType<typeof remainingBudgets> }): unknown {
  const first = decision.remaining[0];
  return {
    error: {
      code: decision.code === "ok" ? "circuit_open" : decision.code,
      message: "BurnGuard blocked this request",
      reason: decision.reason,
      spent_micro_usd: first ? first.spentMicroUsd.toString() : "0",
      remaining_micro_usd: first && first.remainingMicroUsd !== null ? first.remainingMicroUsd.toString() : null,
      limit_micro_usd: first && first.limitMicroUsd !== null ? first.limitMicroUsd.toString() : null,
      spent_usd: first ? formatUsd(first.spentMicroUsd) : "0.000000",
    },
  };
}

function notifyOpen(cfg: AppConfig, decision: { reason: string; status: ReturnType<typeof readCircuitStatus>; remaining: ReturnType<typeof remainingBudgets> }, log: SafeLogger): void {
  const first = decision.remaining[0];
  notifyCircuitOpen(cfg, {
    event: "circuit_open",
    reason: decision.reason,
    status: decision.status,
    spentMicroUsd: first ? first.spentMicroUsd.toString() : "0",
    remainingMicroUsd: first && first.remainingMicroUsd !== null ? first.remainingMicroUsd.toString() : undefined,
    at: new Date().toISOString(),
  }, log);
}

interface UpstreamResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function forwardOnce(target: URL, method: string, headers: Record<string, string | number>, body: Buffer, allowPrivate: boolean, allowedHosts: string[], redirects: number): Promise<UpstreamResult> {
  await assertSafeUrl(target.toString(), { allowedHosts, allowPrivate, allowedProtocols: ["http:", "https:"] });
  const lib = target.protocol === "https:" ? https : http;
  const result = await new Promise<UpstreamResult>((resolve, reject) => {
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: target.pathname + target.search,
        method,
        headers,
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("upstream timeout"));
    });
    req.on("error", reject);
    if (method !== "GET" && method !== "HEAD") {
      req.write(body);
    }
    req.end();
  });
  const loc = result.headers.location;
  if (loc && result.status >= 300 && result.status < 400) {
    if (redirects <= 0) {
      throw new SsrfError("too many redirects");
    }
    const next = new URL(String(loc), target);
    await assertSafeUrl(next.toString(), { allowedHosts, allowPrivate, allowedProtocols: ["http:", "https:"] });
    return forwardOnce(next, method, headers, body, allowPrivate, allowedHosts, redirects - 1);
  }
  return result;
}

async function forwardStream(target: URL, method: string, headers: Record<string, string | number>, body: Buffer, allowPrivate: boolean, allowedHosts: string[], client: http.ServerResponse): Promise<{ status: number; text: string }> {
  await assertSafeUrl(target.toString(), { allowedHosts, allowPrivate, allowedProtocols: ["http:", "https:"] });
  const lib = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: target.pathname + target.search,
        method,
        headers,
        timeout: 60_000,
      },
      (res) => {
        const loc = res.headers.location;
        if (loc && (res.statusCode ?? 0) >= 300 && (res.statusCode ?? 0) < 400) {
          res.resume();
          reject(new SsrfError("streaming redirect is not followed automatically; re-validate the Location host first"));
          return;
        }
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) {
            continue;
          }
          if (k === "connection" || k === "transfer-encoding") {
            continue;
          }
          outHeaders[k] = v;
        }
        if (!outHeaders["content-type"]) {
          outHeaders["content-type"] = "text/event-stream; charset=utf-8";
        }
        client.writeHead(res.statusCode ?? 200, outHeaders);
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => {
          parts.push(c);
          client.write(c);
        });
        res.on("end", () => {
          client.end();
          resolve({ status: res.statusCode ?? 200, text: Buffer.concat(parts).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("upstream timeout"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

export function startGateway(cfg: AppConfig, ledger: Ledger, log: SafeLogger, priceTable?: PriceTable): Gateway {
  const prices = priceTable ?? loadPriceTable(cfg.pricingFile || undefined);
  const allowedHosts = collectAllowedHosts(cfg);
  const server = http.createServer((req, res) => {
    void handle(req, res, cfg, ledger, log, prices, allowedHosts);
  });
  const host = cfg.listen.host || "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    log.warn("gateway is binding a non-loopback address; this is not the default and exposes the local gateway", { host });
  }
  server.listen(cfg.listen.port, host);
  const address = () => {
    const info = server.address();
    const port = typeof info === "object" && info ? info.port : cfg.listen.port;
    return { port, url: "http://" + host + ":" + String(port) };
  };
  return {
    server,
    get port() { return address().port; },
    get url() { return address().url; },
    close() {
      return new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    },
  };
}

export async function listenGateway(cfg: AppConfig, ledger: Ledger, log: SafeLogger, priceTable?: PriceTable): Promise<Gateway> {
  const gw = startGateway(cfg, ledger, log, priceTable);
  await new Promise<void>((resolve, reject) => {
    gw.server.once("listening", () => resolve());
    gw.server.once("error", reject);
    if (gw.server.listening) {
      resolve();
    }
  });
  return gw;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, cfg: AppConfig, ledger: Ledger, log: SafeLogger, prices: PriceTable, allowedHosts: string[]): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const rawUrl = req.url ?? "/";
  let url: URL;
  try {
    url = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    writeJson(res, 400, { error: { code: "bad_request", message: "invalid URL" } });
    return;
  }
  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "http://127.0.0.1",
      "access-control-allow-headers": "authorization, content-type, x-api-key, x-burnguard-provider, x-burnguard-conversation-id, x-burnguard-project-id, x-burnguard-agent-id, anthropic-version, x-goog-api-key",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    });
    res.end();
    return;
  }
  if (method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
    try {
      const status = readCircuitStatus(ledger, cfg);
      writeJson(res, 200, { ok: status.state === "closed", circuit: status.state, reason: status.reason });
    } catch {
      writeJson(res, 200, { ok: false, circuit: "open", reason: "fail_closed" });
    }
    return;
  }
  if (method !== "POST") {
    writeJson(res, 405, { error: { code: "method_not_allowed", message: "use POST for provider routes" } });
    return;
  }
  let body: Buffer;
  try {
    body = await readBody(req, cfg.bodyLimitBytes);
  } catch (err) {
    const code = (err as { code?: string }).code;
    writeJson(res, code === "PAYLOAD_TOO_LARGE" ? 413 : 400, { error: { code: "bad_request", message: safeErrorMessage(err) } });
    return;
  }
  const routed = resolveRoute(req, url, cfg);
  if ("error" in routed) {
    writeJson(res, 404, { error: { code: "unsupported_route", message: routed.error } });
    return;
  }
  let parsedBody: Record<string, unknown> = {};
  try {
    parsedBody = body.length ? JSON.parse(body.toString("utf8")) as Record<string, unknown> : {};
  } catch {
    parsedBody = {};
  }
  const model = extractModel(url.pathname, parsedBody, routed.provider);
  const meta = extractMeta(req, parsedBody);
  const isEmbedding = routed.kind === "openai-embeddings";
  const estTokens = estimateTokensFromBytes(body.length);
  const estCost = estimateCost(prices, model, estTokens, 0, isEmbedding);
  const signature = shortSignature(model, url.pathname, body);
  const nowMs = Date.now();
  let decision;
  try {
    decision = evaluateGuard(ledger, cfg, {
      nowMs,
      provider: routed.provider,
      model,
      projectId: meta.projectId,
      agentId: meta.agentId,
      conversationId: meta.conversationId,
      signature,
      estimatedCostMicroUsd: estCost,
      estimatedTokens: estTokens,
    });
  } catch {
    writeJson(res, 429, { error: { code: "fail_closed", message: "BurnGuard failed closed", reason: "evaluation failed" } });
    return;
  }
  if (!decision.allow) {
    try {
      ledger.recordUsage({
        tsMs: nowMs,
        provider: routed.provider,
        model,
        projectId: meta.projectId,
        agentId: meta.agentId,
        conversationId: meta.conversationId,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costMicroUsd: 0n,
        requestId: hdr(req, "x-request-id") ?? randomUUID(),
        route: url.pathname,
        result: "blocked",
        signature,
      });
    } catch {
      // still block
    }
    if (decision.status.state === "open") {
      notifyOpen(cfg, decision, log);
    }
    log.info("request blocked", { route: url.pathname, provider: routed.provider, model, code: decision.code });
    writeJson(res, 429, circuitPayload(decision));
    return;
  }
  let target: URL;
  try {
    target = new URL(joinUrl(routed.baseUrl, routed.pathAndQuery));
  } catch {
    writeJson(res, 502, { error: { code: "bad_upstream", message: "invalid upstream URL" } });
    return;
  }
  const outHeaders: Record<string, string | number> = {
    host: target.host,
    "content-length": body.length,
    "accept-encoding": "identity",
  };
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) {
      continue;
    }
    if (!PASSTHROUGH.has(k.toLowerCase())) {
      continue;
    }
    outHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
  }
  const stream = parsedBody.stream === true || url.pathname.includes("streamGenerateContent");
  const requestId = hdr(req, "x-request-id") ?? randomUUID();
  try {
    if (stream) {
      const up = await forwardStream(target, method, outHeaders, body, cfg.allowPrivateUpstreams, allowedHosts, res);
      const usage = parseUsageFromSse(routed.kind, up.text);
      const prompt = usage?.promptTokens ?? estTokens;
      const completion = usage?.completionTokens ?? 0;
      const total = usage?.totalTokens ?? prompt + completion;
      const cost = usage?.costMicroUsd ?? estimateCost(prices, model, prompt, completion, isEmbedding);
      ledger.recordUsage({
        tsMs: Date.now(), provider: routed.provider, model, projectId: meta.projectId, agentId: meta.agentId,
        conversationId: meta.conversationId, promptTokens: prompt, completionTokens: completion, totalTokens: total,
        costMicroUsd: cost, requestId, route: url.pathname, result: up.status >= 200 && up.status < 400 ? "ok" : "error", signature,
      });
      log.info("request proxied", { route: url.pathname, provider: routed.provider, model, status: up.status, tokens: total, cost: cost.toString() });
      return;
    }
    const up = await forwardOnce(target, method, outHeaders, body, cfg.allowPrivateUpstreams, allowedHosts, 3);
    const text = up.body.toString("utf8");
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    const usage = parseUsageFromJson(routed.kind, parsed) ?? parseUsageFromSse(routed.kind, text);
    const prompt = usage?.promptTokens ?? estTokens;
    const completion = usage?.completionTokens ?? 0;
    const total = usage?.totalTokens ?? prompt + completion;
    const cost = usage?.costMicroUsd ?? estimateCost(prices, model, prompt, completion, isEmbedding);
    ledger.recordUsage({
      tsMs: Date.now(), provider: routed.provider, model, projectId: meta.projectId, agentId: meta.agentId,
      conversationId: meta.conversationId, promptTokens: prompt, completionTokens: completion, totalTokens: total,
      costMicroUsd: cost, requestId, route: url.pathname, result: up.status >= 200 && up.status < 400 ? "ok" : "error", signature,
    });
    log.info("request proxied", { route: url.pathname, provider: routed.provider, model, status: up.status, tokens: total, cost: cost.toString() });
    const sendHeaders: Record<string, string | string[] | number> = {};
    for (const [k, v] of Object.entries(up.headers)) {
      if (v === undefined || k === "transfer-encoding" || k === "connection") {
        continue;
      }
      sendHeaders[k] = v;
    }
    if (!sendHeaders["content-type"]) {
      sendHeaders["content-type"] = "application/json; charset=utf-8";
    }
    sendHeaders["content-length"] = up.body.length;
    res.writeHead(up.status, sendHeaders);
    res.end(up.body);
  } catch (err) {
    log.error("upstream failure", err);
    const blocked = err instanceof SsrfError;
    writeJson(res, blocked ? 403 : 502, {
      error: {
        code: blocked ? "ssrf_blocked" : "upstream_error",
        message: blocked ? "upstream host was rejected by the allowlist or SSRF guard" : "upstream request failed",
        reason: safeErrorMessage(err),
      },
    });
  }
}

export function bindAddressInfo(server: http.Server): { host: string; port: number } {
  const info = server.address() as AddressInfo | null;
  return { host: info?.address ?? "127.0.0.1", port: info?.port ?? 0 };
}
