import { appendFileSync } from "node:fs";
import path from "node:path";
import { redactDeep, redactString, safeErrorMessage } from "./redactor.js";
import { ensureDir } from "./paths.js";

export class SafeLogger {
  constructor(private readonly filePath: string | null) {}

  info(msg: string, meta?: Record<string, unknown>): void {
    this.write("info", msg, meta);
  }

  warn(msg: string, meta?: Record<string, unknown>): void {
    this.write("warn", msg, meta);
  }

  error(msg: string, meta?: Record<string, unknown> | unknown): void {
    if (meta instanceof Error) {
      this.write("error", msg, { error: safeErrorMessage(meta) });
      return;
    }
    this.write("error", msg, meta as Record<string, unknown> | undefined);
  }

  private write(level: string, msg: string, meta?: Record<string, unknown>): void {
    const rec: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: redactString(msg),
    };
    if (meta) {
      rec.meta = redactDeep(meta);
    }
    const line = JSON.stringify(rec) + "\n";
    if (this.filePath) {
      try {
        ensureDir(path.dirname(this.filePath));
        appendFileSync(this.filePath, line, "utf8");
      } catch {
        // logging must never throw into the request path
      }
    }
  }
}
