import { isIP } from "node:net";
import { promises as dns } from "node:dns";

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

export interface SsrfOptions {
  allowedHosts: string[];
  allowPrivate: boolean;
  allowedProtocols?: string[];
}

const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "0.0.0.0",
  "[::]",
  "[::1]",
]);

export function isAllDigits(s: string): boolean {
  if (s.length === 0) {
    return false;
  }
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) {
      return false;
    }
  }
  return true;
}

function normalizeHost(hostname: string): string {
  let h = hostname.toLowerCase();
  if (h.endsWith(".")) {
    h = h.slice(0, -1);
  }
  if (h.startsWith("[") && h.endsWith("]")) {
    h = h.slice(1, -1);
  }
  return h;
}

export function hostAllowed(hostname: string, allowedHosts: string[]): boolean {
  const h = normalizeHost(hostname);
  for (const raw of allowedHosts) {
    const a = normalizeHost(raw);
    if (h === a) {
      return true;
    }
    if (a.startsWith("*.") && (h === a.slice(2) || h.endsWith("." + a.slice(2)))) {
      return true;
    }
  }
  return false;
}

function octet(part: string): number | null {
  if (!isAllDigits(part)) {
    return null;
  }
  const v = Number(part);
  if (!Number.isInteger(v) || v < 0 || v > 255) {
    return null;
  }
  return v;
}

export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let n = 0;
  for (const p of parts) {
    const v = octet(p);
    if (v === null) {
      return null;
    }
    n = n * 256 + v;
  }
  return n;
}

function inCidr(ipInt: number, base: number, maskBits: number): boolean {
  const shift = 32 - maskBits;
  const mask = maskBits === 0 ? 0 : (0xffffffff << shift) >>> 0;
  return ((ipInt >>> 0) & mask) === (base & mask);
}

export function isBlockedIp(ip: string): boolean {
  let v = ip;
  if (v.toLowerCase().startsWith("::ffff:")) {
    v = v.slice(7);
  }
  const kind = isIP(v);
  if (kind === 4) {
    const n = ipv4ToInt(v);
    if (n === null) {
      return true;
    }
    const ranges: Array<[number, number]> = [
      [0x00000000, 8],
      [0x7f000000, 8],
      [0x0a000000, 8],
      [0xac100000, 12],
      [0xc0a80000, 16],
      [0xa9fe0000, 16],
      [0x64400000, 10],
      [0xc0000000, 24],
      [0xc0000200, 24],
      [0xc6336400, 24],
      [0xcb007100, 24],
      [0xe0000000, 4],
      [0xf0000000, 4],
    ];
    for (const [base, bits] of ranges) {
      if (inCidr(n, base, bits)) {
        return true;
      }
    }
    return false;
  }
  if (kind === 6) {
    const lower = v.toLowerCase();
    if (lower === "::1" || lower === "::" || lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") {
      return true;
    }
    if (lower.startsWith("fe80:") || lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
      return true;
    }
    if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("ff")) {
      return true;
    }
    return false;
  }
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (BLOCKED_HOSTS.has(h) || BLOCKED_HOSTS.has("[" + h + "]")) {
    return true;
  }
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  if (isIP(h) && isBlockedIp(h)) {
    return true;
  }
  return false;
}

export async function assertSafeUrl(raw: string, opts: SsrfOptions): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError("invalid URL");
  }
  const protocols = opts.allowedProtocols ?? ["http:", "https:"];
  if (!protocols.includes(url.protocol)) {
    throw new SsrfError("protocol not allowed");
  }
  const host = normalizeHost(url.hostname);
  if (!host) {
    throw new SsrfError("missing host");
  }
  if (!hostAllowed(host, opts.allowedHosts)) {
    throw new SsrfError("host not in allowlist");
  }
  if (!opts.allowPrivate && isBlockedHostname(host)) {
    throw new SsrfError("blocked host");
  }
  if (isIP(host)) {
    if (!opts.allowPrivate && isBlockedIp(host)) {
      throw new SsrfError("blocked IP address");
    }
    return url;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new SsrfError("DNS lookup failed");
  }
  if (addrs.length === 0) {
    throw new SsrfError("DNS lookup returned no addresses");
  }
  if (!opts.allowPrivate) {
    for (const a of addrs) {
      if (isBlockedIp(a.address)) {
        throw new SsrfError("resolved to a blocked IP address");
      }
    }
  }
  return url;
}

export function hostsFromBaseUrl(baseUrl: string): string[] {
  try {
    return [normalizeHost(new URL(baseUrl).hostname)];
  } catch {
    return [];
  }
}
