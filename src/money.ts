export const MICRO_USD_PER_USD = 1_000_000n;
export const TOKENS_PER_MILLION = 1_000_000n;

const INT_RE = new RegExp("^-?\\d+$");
const DEC_RE = new RegExp("^-?\\d+(\\.\\d+)?$");

export function parseDigitInt(value: string): bigint {
  const s = value.trim();
  if (!INT_RE.test(s)) {
    throw new Error("expected an integer digit string");
  }
  return BigInt(s);
}

export function parseMicroUsd(value: string | number | bigint): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error("money must be an integer micro-USD amount");
    }
    return BigInt(value);
  }
  return parseDigitInt(value);
}

export function decimalDollarsToMicro(raw: string): bigint {
  const s = raw.trim();
  const neg = s.startsWith("-");
  const body = s.startsWith("+") || s.startsWith("-") ? s.slice(1) : s;
  if (!DEC_RE.test(body)) {
    throw new Error("invalid decimal dollar amount");
  }
  const dot = body.indexOf(".");
  const wholeStr = dot === -1 ? body : body.slice(0, dot);
  const fracSrc = dot === -1 ? "" : body.slice(dot + 1);
  const frac = (fracSrc + "000000").slice(0, 6);
  const next = fracSrc.length > 6 ? fracSrc[6] : "0";
  let micro = BigInt(wholeStr) * MICRO_USD_PER_USD + BigInt(frac);
  if (next !== undefined && next >= "5") {
    micro += 1n;
  }
  return neg ? -micro : micro;
}

export function maybeCostToMicro(value: unknown): bigint | null {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return null;
    }
    return decimalDollarsToMicro(value.toFixed(8));
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (INT_RE.test(s)) {
      return BigInt(s);
    }
    if (DEC_RE.test(s)) {
      return decimalDollarsToMicro(s);
    }
  }
  return null;
}

export function formatUsd(micro: bigint): string {
  const sign = micro < 0n ? "-" : "";
  const abs = micro < 0n ? -micro : micro;
  const whole = abs / MICRO_USD_PER_USD;
  const frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, "0");
  return sign + whole.toString() + "." + frac;
}

export function tokenCost(tokens: bigint, microUsdPerMillion: bigint): bigint {
  return (tokens * microUsdPerMillion) / TOKENS_PER_MILLION;
}
