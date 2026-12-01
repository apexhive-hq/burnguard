import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decimalDollarsToMicro, formatUsd, maybeCostToMicro, parseMicroUsd, tokenCost } from "../src/money.js";

describe("money", () => {
  it("parses integer micro-USD with BigInt and rejects junk", () => {
    assert.equal(parseMicroUsd("123"), 123n);
    assert.equal(parseMicroUsd(50), 50n);
    assert.equal(parseMicroUsd(9n), 9n);
    assert.throws(() => parseMicroUsd("1.5"));
    assert.throws(() => parseMicroUsd(1.5));
    assert.throws(() => parseMicroUsd("0x10"));
  });
  it("converts decimal dollars without parseInt", () => {
    assert.equal(decimalDollarsToMicro("1.25"), 1_250_000n);
    assert.equal(decimalDollarsToMicro("0.000001"), 1n);
    assert.equal(decimalDollarsToMicro("-2.5"), -2_500_000n);
    assert.equal(maybeCostToMicro(0.01), 10_000n);
    assert.equal(maybeCostToMicro("not-a-cost"), null);
  });
  it("formats USD and computes token cost with integer math", () => {
    assert.equal(formatUsd(1_250_000n), "1.250000");
    assert.equal(formatUsd(-3n), "-0.000003");
    assert.equal(tokenCost(1_000_000n, 2_500_000n), 2_500_000n);
    assert.equal(tokenCost(12n, 2_500_000n), 30n);
  });
});
