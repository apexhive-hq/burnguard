import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AppConfig, CircuitStatus } from "./types.js";
import { assertSafeUrl } from "./ssrf.js";
import { redactUrl, safeErrorMessage } from "./redactor.js";
import type { SafeLogger } from "./log.js";

export interface WebhookPayload {
  event: string;
  reason: string;
  status: CircuitStatus;
  spentMicroUsd?: string;
  remainingMicroUsd?: string;
  at: string;
}

export interface WebhookAttempt {
  url: string;
  ok: boolean;
  error?: string;
}

const attempts: WebhookAttempt[] = [];

export function recentWebhookAttempts(): WebhookAttempt[] {
  return attempts.slice(-20);
}

export function clearWebhookAttempts(): void {
  attempts.length = 0;
}

export function notifyCircuitOpen(cfg: AppConfig, payload: WebhookPayload, log?: SafeLogger): void {
  const hooks = cfg.webhooks ?? [];
  if (hooks.length === 0) {
    return;
  }
  setImmediate(() => {
    for (const hook of hooks) {
      const events = hook.events ?? ["circuit_open"];
      if (!events.includes(payload.event)) {
        continue;
      }
      void deliverWebhook(hook.url, payload, cfg.allowPrivateWebhooks, log).catch((err: unknown) => {
        log?.warn("webhook failed", { error: safeErrorMessage(err) });
      });
    }
  });
}

export async function deliverWebhook(url: string, payload: WebhookPayload, allowPrivate: boolean, log?: SafeLogger): Promise<boolean> {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    attempts.push({ url: redactUrl(url), ok: false, error: "invalid webhook URL" });
    return false;
  }
  try {
    const parsed = await assertSafeUrl(url, {
      allowedHosts: [host],
      allowPrivate,
      allowedProtocols: ["http:", "https:"],
    });
    await postJson(parsed, payload);
    attempts.push({ url: redactUrl(url), ok: true });
    return true;
  } catch (err) {
    const error = safeErrorMessage(err);
    attempts.push({ url: redactUrl(url), ok: false, error });
    log?.warn("webhook delivery blocked or failed", { error });
    return false;
  }
}

function postJson(url: URL, payload: WebhookPayload): Promise<void> {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const lib = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = lib(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": body.length,
          "user-agent": "burnguard/1.0.0",
        },
        timeout: 2000,
      },
      (res) => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          resolve();
        } else {
          reject(new Error("webhook status " + String(res.statusCode ?? 0)));
        }
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("webhook timeout"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
