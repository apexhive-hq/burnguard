import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { clearWebhookAttempts, deliverWebhook, notifyCircuitOpen, recentWebhookAttempts } from "../src/webhook.js";
import { testConfig, tempDir, cleanupDir } from "./helpers.js";

describe("webhook", () => {
  it("fails closed on private or metadata webhook URLs without blocking the caller", async () => {
    clearWebhookAttempts();
    const blocked = await deliverWebhook("http://169.254.169.254/hook", { event: "circuit_open", reason: "test", status: { state: "open", reason: "test", openedAtMs: 1, trippedBy: "test", killFilePresent: false }, at: new Date().toISOString() }, false);
    assert.equal(blocked, false);
    const loop = await deliverWebhook("http://127.0.0.1:9/hook", { event: "circuit_open", reason: "test", status: { state: "open", reason: "test", openedAtMs: 1, trippedBy: "test", killFilePresent: false }, at: new Date().toISOString() }, false);
    assert.equal(loop, false);
    const attempts = recentWebhookAttempts();
    assert.ok(attempts.length >= 2);
    assert.ok(attempts.every((a) => a.ok === false));
  });

  it("delivers a circuit-open event to an allowed loopback receiver without awaiting on the notify path", async () => {
    const dir = tempDir();
    const received: unknown[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const cfg = testConfig(dir);
    cfg.allowPrivateWebhooks = true;
    cfg.webhooks = [{ url: "http://127.0.0.1:" + String(port) + "/hook", events: ["circuit_open"] }];
    clearWebhookAttempts();
    const started = Date.now();
    notifyCircuitOpen(cfg, { event: "circuit_open", reason: "budget_exceeded", status: { state: "open", reason: "budget_exceeded", openedAtMs: started, trippedBy: "budget", killFilePresent: false }, at: new Date().toISOString() });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 50, "notifyCircuitOpen must return without waiting on the network");
    for (let i = 0; i < 40 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(received.length, 1);
    const body = received[0] as { event?: string; reason?: string };
    assert.equal(body.event, "circuit_open");
    assert.equal(body.reason, "budget_exceeded");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanupDir(dir);
  });
});
