const SECRET_HEADER = new RegExp("authorization|x-api-key|api-key|x-goog-api-key|anthropic-api-key|x-auth-token|proxy-authorization", "i");
const SECRET_QUERY = new RegExp("(?:^|&)(key|api_key|api-key|access_token|token|authorization)=([^&]*)", "ig");
const BEARER = new RegExp("Bearer\\s+[A-Za-z0-9._\\-]+", "gi");
const SK = new RegExp("(sk-[A-Za-z0-9]{8,}|sk-ant-[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_\\-]{8,})", "g");
const PROMPT_KEYS = new Set(["prompt", "input", "messages", "content", "system", "contents", "instructions"]);

export function redactString(value: string): string {
  let out = value.replace(BEARER, "Bearer [REDACTED]");
  out = out.replace(SK, "[REDACTED_KEY]");
  out = out.replace(SECRET_QUERY, function (_m, name) {
    return "&" + String(name) + "=[REDACTED]";
  });
  return out;
}

export function isSecretHeader(name: string): boolean {
  return SECRET_HEADER.test(name);
}

export function redactHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const joined = Array.isArray(value) ? value.join(",") : (value ?? "");
    out[key] = isSecretHeader(key) ? "[REDACTED]" : redactString(joined);
  }
  return out;
}

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.search) {
      u.search = redactString(u.search);
    }
    return u.toString();
  } catch {
    return redactString(raw);
  }
}

export function redactDeep(value: unknown, keyHint?: string): unknown {
  if (typeof value === "string") {
    if (keyHint && PROMPT_KEYS.has(keyHint.toLowerCase())) {
      return "[REDACTED_BODY]";
    }
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, keyHint));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PROMPT_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED_BODY]";
      } else {
        out[k] = redactDeep(v, k);
      }
    }
    return out;
  }
  return value;
}

export function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return redactString(err.message);
  }
  return redactString(String(err));
}
