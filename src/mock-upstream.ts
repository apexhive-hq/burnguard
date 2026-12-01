import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockRequest {
  method: string;
  url: string;
  hasAuthorization: boolean;
  hasApiKey: boolean;
  contentType: string;
  bodyLength: number;
}

export interface MockUpstream {
  server: http.Server;
  port: number;
  url: string;
  requestCount: number;
  requests: MockRequest[];
  reset(): void;
  close(): Promise<void>;
}

function hasHeader(req: http.IncomingMessage, name: string): boolean {
  const v = req.headers[name.toLowerCase()];
  return typeof v === "string" ? v.length > 0 : Array.isArray(v) && v.length > 0;
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": buf.length });
  res.end(buf);
}

export function startMockUpstream(): Promise<MockUpstream> {
  let requestCount = 0;
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requestCount += 1;
      const body = Buffer.concat(chunks);
      const rec: MockRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        hasAuthorization: hasHeader(req, "authorization"),
        hasApiKey: hasHeader(req, "x-api-key") || hasHeader(req, "x-goog-api-key") || hasHeader(req, "anthropic-api-key"),
        contentType: String(req.headers["content-type"] ?? ""),
        bodyLength: body.length,
      };
      requests.push(rec);
      const url = req.url ?? "/";
      let parsed: Record<string, unknown> = {};
      try {
        parsed = body.length ? JSON.parse(body.toString("utf8")) as Record<string, unknown> : {};
      } catch {
        parsed = {};
      }
      const stream = parsed.stream === true || url.includes("streamGenerateContent");
      const model = typeof parsed.model === "string" ? parsed.model : "mock-model";
      if (url.startsWith("/v1/embeddings")) {
        writeJson(res, 200, { object: "list", data: [{ embedding: [0.1, 0.2], index: 0 }], usage: { prompt_tokens: 8, total_tokens: 8 }, model });
        return;
      }
      if (url.includes("generateContent") || url.includes("/v1beta/")) {
        const gemini = { candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, totalTokenCount: 15 } };
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write("data: " + JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }) + "\n\n");
          res.write("data: " + JSON.stringify(gemini) + "\n\n");
          res.end();
          return;
        }
        writeJson(res, 200, gemini);
        return;
      }
      if (url.startsWith("/v1/messages")) {
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          res.write("event: message_start\ndata: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 0 } } }) + "\n\n");
          res.write("event: message_delta\ndata: " + JSON.stringify({ type: "message_delta", usage: { output_tokens: 6 } }) + "\n\n");
          res.write("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
          res.end();
          return;
        }
        writeJson(res, 200, { id: "msg_mock", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 6 }, model });
        return;
      }
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        res.write("data: " + JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" } }] }) + "\n\n");
        res.write("data: " + JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + "\n\n");
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (url.startsWith("/v1/responses")) {
        writeJson(res, 200, { id: "resp_mock", output_text: "ok", usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 }, model });
        return;
      }
      writeJson(res, 200, { id: "chatcmpl-mock", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }, model });
    });
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      const state: MockUpstream = {
        server,
        port,
        url: "http://127.0.0.1:" + String(port),
        get requestCount() { return requestCount; },
        requests,
        reset() { requestCount = 0; requests.length = 0; },
        close() {
          return new Promise((resClose, rej) => server.close((err) => err ? rej(err) : resClose()));
        },
      };
      resolve(state);
    });
    server.on("error", reject);
  });
}
