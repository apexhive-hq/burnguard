import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isSecretHeader, redactDeep, redactHeaders, redactString, redactUrl } from "../src/redactor.js";

describe("redactor", () => {
  it("redacts bearer tokens, API keys and secret headers", () => {
    assert.equal(isSecretHeader("Authorization"), true);
    assert.equal(isSecretHeader("x-api-key"), true);
    assert.match(redactString("Bearer sk-abcdefghijklmnopqrstuvwxyz"), /\[REDACTED\]/);
    assert.match(redactString("sk-abcdefghijklmnopqrstuvwxyz"), /REDACTED/);
    const headers = redactHeaders({ authorization: "Bearer secret-value-12345678", "x-api-key": "abc", accept: "application/json" });
    assert.equal(headers.authorization, "[REDACTED]");
    assert.equal(headers["x-api-key"], "[REDACTED]");
    assert.equal(headers.accept, "application/json");
  });
  it("redacts prompt bodies and key query parameters", () => {
    const body = redactDeep({ model: "gpt-4o", messages: [{ role: "user", content: "secret prompt text" }] }) as any;
    assert.equal(body.messages, "[REDACTED_BODY]");
    assert.equal(body.model, "gpt-4o");
    assert.match(redactUrl("https://generativelanguage.googleapis.com/v1?key=AIzaSyFakeKey123456"), /REDACTED/);
  });
});
