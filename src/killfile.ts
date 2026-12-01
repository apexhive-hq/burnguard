import { existsSync } from "node:fs";

export function killFilePresent(killFilePath: string): boolean {
  try {
    return existsSync(killFilePath);
  } catch {
    return true;
  }
}
