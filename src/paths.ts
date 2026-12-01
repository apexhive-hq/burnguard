import path from "node:path";
import { mkdirSync } from "node:fs";

export interface PathOverrides {
  configPath?: string;
  dbPath?: string;
  dataDir?: string;
  killFile?: string;
  logPath?: string;
  pricingFile?: string;
}

export function resolveUserPath(input: string, cwd?: string): string {
  const base = cwd ?? process.cwd();
  return path.resolve(base, input);
}

export function defaultDataDir(cwd?: string): string {
  return resolveUserPath(".burnguard", cwd);
}

export function envOverride(name: string): string | undefined {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") {
    return undefined;
  }
  return v;
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}
