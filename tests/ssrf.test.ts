import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertSafeUrl, hostAllowed, isBlockedIp, SsrfError } from "../src/ssrf.js";

describe("ssrf", () => {
  it("blocks loopback, private, link-local and metadata IPs", () => {
    assert.equal(isBlockedIp("127.0.0.1"), true);
    assert.equal(isBlockedIp("10.1.2.3"), true);
    assert.equal(isBlockedIp("172.16.0.9"), true);
    assert.equal(isBlockedIp("192.168.1.1"), true);
    assert.equal(isBlockedIp("169.254.169.254"), true);
    assert.equal(isBlockedIp("0.0.0.0"), true);
    assert.equal(isBlockedIp("::1"), true);
    assert.equal(isBlockedIp("8.8.8.8"), false);
    assert.equal(isBlockedIp("1.1.1.1"), false);
  });
  it("enforces allowlists", () => {
    assert.equal(hostAllowed("api.openai.com", ["api.openai.com"]), true);
    assert.equal(hostAllowed("evil.example", ["api.openai.com"]), false);
    assert.equal(hostAllowed("api.openai.com", ["*.openai.com"]), true);
  });
  it("rejects non-http protocols and unallowlisted or private URLs", async () => {
    await assert.rejects(() => assertSafeUrl("file:///etc/passwd", { allowedHosts: ["etc"], allowPrivate: false }), SsrfError);
    await assert.rejects(() => assertSafeUrl("http://evil.example/v1", { allowedHosts: ["api.openai.com"], allowPrivate: false }), SsrfError);
    await assert.rejects(() => assertSafeUrl("http://127.0.0.1:9/", { allowedHosts: ["127.0.0.1"], allowPrivate: false }), SsrfError);
    await assert.rejects(() => assertSafeUrl("http://169.254.169.254/latest/meta-data/", { allowedHosts: ["169.254.169.254"], allowPrivate: false }), SsrfError);
    const ok = await assertSafeUrl("http://127.0.0.1:9/health", { allowedHosts: ["127.0.0.1"], allowPrivate: true });
    assert.equal(ok.hostname, "127.0.0.1");
  });
});
