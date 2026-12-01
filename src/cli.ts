#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { VERSION, PRODUCT, VENDOR } from "./version.js";
import { defaultConfig, loadConfigFile, writeExampleConfig } from "./config.js";
import type { PathOverrides } from "./paths.js";
import { ensureDir, envOverride, resolveUserPath } from "./paths.js";
import { Ledger } from "./ledger.js";
import { readCircuitStatus, remainingBudgets, resetCircuit, tripCircuit } from "./circuit.js";
import { listenGateway } from "./proxy.js";
import { SafeLogger } from "./log.js";
import { formatUsd, parseMicroUsd } from "./money.js";
import { loadPriceTable, validatePriceTable } from "./pricing.js";
import { runMcpStdio } from "./mcp.js";
import { runDemo } from "./demo.js";
import type { AppConfig, BudgetDimension, BudgetWindow } from "./types.js";

interface Args {
  command: string;
  rest: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--help" || a === "-h") {
      flags.help = true;
      continue;
    }
    if (a === "--version" || a === "-V" || a === "-v") {
      flags.version = true;
      continue;
    }
    if (a === "--demo") {
      flags.demo = true;
      continue;
    }
    if (a === "--json" || a === "--force" || a === "--yes") {
      flags[a.slice(2)] = true;
      continue;
    }
    if (a.startsWith("--") && a.includes("=")) {
      const eq = a.indexOf("=");
      flags[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positional.push(a);
  }
  const command = positional[0] ?? "";
  return { command, rest: positional.slice(1), flags };
}

function flag(args: Args, name: string): string | undefined {
  const v = args.flags[name];
  return typeof v === "string" ? v : undefined;
}

function printHelp(): void {
  const lines = [
    PRODUCT + " " + VERSION + " — " + VENDOR,
    "Local-first AI API and agent spend circuit breaker.",
    "",
    "Usage:",
    "  burnguard [options] <command>",
    "",
    "Global options:",
    "  --help, -h              Show this help",
    "  --version, -v           Print the version",
    "  --config <path>         Config file path (or BURNGUARD_CONFIG)",
    "  --db <path>             Ledger SQLite path (or BURNGUARD_DB)",
    "  --data-dir <path>       Data directory (or BURNGUARD_DATA_DIR)",
    "  --kill-file <path>      Emergency kill file path (or BURNGUARD_KILL_FILE)",
    "  --demo                  Offline simulation against a local mock upstream",
    "",
    "Commands:",
    "  init        Create a config file and empty ledger",
    "  serve       Start the loopback HTTP gateway",
    "  status      Show circuit state, spend, and remaining budget",
    "  budget      list | set  Manage budget ceilings",
    "  trip        Manually open the circuit",
    "  reset       Close the circuit (requires --yes)",
    "  report      Print a spend report (--json for machine-readable output)",
    "  mcp         Start the MCP server on stdio",
    "  pricing     Show or validate the price table",
    "  demo        Same as --demo: offline load simulation, no paid APIs",
    "",
    "Examples:",
    "  burnguard --config ./tmp-bg/burnguard.config.json --db ./tmp-bg/burnguard.db init",
    "  burnguard --config ./tmp-bg/burnguard.config.json status",
    "  burnguard --config ./tmp-bg/burnguard.config.json budget set --dimension global --window daily --micro-usd 50000000",
    "  burnguard --demo",
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

function overridesFrom(args: Args): PathOverrides {
  return {
    configPath: flag(args, "config"),
    dbPath: flag(args, "db"),
    dataDir: flag(args, "data-dir"),
    killFile: flag(args, "kill-file"),
  };
}

function resolveConfigPath(args: Args): string {
  return resolveUserPath(flag(args, "config") ?? envOverride("BURNGUARD_CONFIG") ?? "burnguard.config.json");
}

function loadOrThrow(args: Args): AppConfig {
  const configPath = resolveConfigPath(args);
  return loadConfigFile(configPath, overridesFrom(args));
}

function openLedger(cfg: AppConfig): Ledger {
  ensureDir(path.dirname(cfg.dbPath));
  return new Ledger(cfg.dbPath);
}

function printStatus(cfg: AppConfig, ledger: Ledger): void {
  const status = readCircuitStatus(ledger, cfg);
  const remaining = remainingBudgets(ledger, cfg, {
    nowMs: Date.now(), provider: "openai", model: "default", estimatedCostMicroUsd: 0n, estimatedTokens: 0,
  });
  process.stdout.write("Circuit: " + status.state + "\n");
  process.stdout.write("Reason: " + (status.reason ?? "-") + "\n");
  process.stdout.write("Kill file: " + (status.killFilePresent ? "PRESENT (circuit forced open; delete the file to recover)" : "absent") + "\n");
  if (remaining.length === 0) {
    process.stdout.write("Budgets: none configured" + "\n");
  }
  for (const row of remaining) {
    const limit = row.limitMicroUsd === null ? "unlimited" : formatUsd(row.limitMicroUsd);
    const left = row.remainingMicroUsd === null ? "-" : formatUsd(row.remainingMicroUsd);
    process.stdout.write(
      row.dimension + "/" + row.key + " " + row.window + ": spent " + formatUsd(row.spentMicroUsd) + "  limit " + limit + "  remaining " + left + "\n",
    );
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.flags.help) {
    printHelp();
    return 0;
  }
  if (args.flags.version) {
    process.stdout.write(PRODUCT + " " + VERSION + "\n");
    return 0;
  }
  if (args.flags.demo || args.command === "demo") {
    const result = await runDemo();
    return result.tripped || result.requestsOk > 0 ? 0 : 1;
  }
  if (!args.command) {
    printHelp();
    return 0;
  }
  if (args.command === "init") {
    const configPath = resolveConfigPath(args);
    if (existsSync(configPath) && !args.flags.force) {
      process.stderr.write("config already exists: " + configPath + " (use --force to overwrite)" + "\n");
      return 1;
    }
    const ov = overridesFrom(args);
    const cfg = defaultConfig();
    if (ov.dataDir) { cfg.dataDir = resolveUserPath(ov.dataDir); }
    if (ov.dbPath) { cfg.dbPath = resolveUserPath(ov.dbPath); } else { cfg.dbPath = path.join(cfg.dataDir, "burnguard.db"); }
    cfg.logPath = path.join(cfg.dataDir, "burnguard.log");
    if (ov.killFile) { cfg.killFile = resolveUserPath(ov.killFile); } else { cfg.killFile = path.join(cfg.dataDir, "BURNGUARD.KILL"); }
    ensureDir(cfg.dataDir);
    writeExampleConfig(configPath, cfg);
    const ledger = new Ledger(cfg.dbPath);
    ledger.close();
    process.stdout.write("Wrote " + configPath + "\n");
    process.stdout.write("Ledger " + cfg.dbPath + "\n");
    return 0;
  }
  if (args.command === "serve") {
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    const log = new SafeLogger(cfg.logPath);
    const gw = await listenGateway(cfg, ledger, log);
    process.stdout.write("BurnGuard listening on " + gw.url + "\n");
    process.stdout.write("Point your SDK base URL at this address. Default bind is 127.0.0.1 only." + "\n");
    const stop = () => {
      void gw.close().finally(() => { ledger.close(); process.exit(0); });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await new Promise(() => { /* run until signal */ });
    return 0;
  }
  if (args.command === "status") {
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    try { printStatus(cfg, ledger); } finally { ledger.close(); }
    return 0;
  }
  if (args.command === "budget") {
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    try {
      const sub = args.rest[0] ?? "list";
      if (sub === "list") {
        printStatus(cfg, ledger);
        const rows = ledger.listBudgets();
        process.stdout.write("Ledger budget overrides: " + String(rows.length) + "\n");
        for (const row of rows) {
          process.stdout.write(row.dimension + " " + row.key + " " + row.window + " micro=" + (row.limitMicroUsd === null ? "-" : row.limitMicroUsd.toString()) + "\n");
        }
        return 0;
      }
      if (sub === "set") {
        const dimension = (flag(args, "dimension") ?? "global") as BudgetDimension;
        const key = flag(args, "key") ?? (dimension === "global" ? "*" : "");
        const window = (flag(args, "window") ?? "daily") as BudgetWindow;
        const microRaw = flag(args, "micro-usd");
        const tokensRaw = flag(args, "tokens");
        if (!key && dimension !== "global") {
          process.stderr.write("--key is required unless --dimension global" + "\n");
          return 1;
        }
        const micro = microRaw === undefined ? null : parseMicroUsd(microRaw);
        const tokens = tokensRaw === undefined ? null : parseMicroUsd(tokensRaw);
        ledger.setBudget(dimension, key || "*", window, micro, tokens);
        process.stdout.write("Budget updated: " + dimension + "/" + (key || "*") + " " + window + "\n");
        return 0;
      }
      process.stderr.write("unknown budget subcommand" + "\n");
      return 1;
    } finally { ledger.close(); }
  }
  if (args.command === "trip") {
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    try {
      const reason = flag(args, "reason") ?? "manual_trip";
      tripCircuit(ledger, reason, "cli", Date.now());
      printStatus(cfg, ledger);
    } finally { ledger.close(); }
    return 0;
  }
  if (args.command === "reset") {
    if (!args.flags.yes) {
      process.stderr.write("reset requires --yes (this is a deliberate confirmation; MCP tools cannot reset the circuit)" + "\n");
      return 1;
    }
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    try {
      const status = resetCircuit(ledger, Date.now(), cfg);
      if (status.killFilePresent) {
        process.stderr.write("Kill file is still present; delete it before the circuit can close." + "\n");
        printStatus(cfg, ledger);
        return 2;
      }
      printStatus(cfg, ledger);
    } finally { ledger.close(); }
    return 0;
  }
  if (args.command === "report") {
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    try {
      const rows = ledger.listUsage({ sinceMs: 0 }, 10000);
      const spent = rows.filter((r) => r.result === "ok").reduce((a, r) => a + r.costMicroUsd, 0n);
      const tokens = rows.filter((r) => r.result === "ok").reduce((a, r) => a + BigInt(r.totalTokens), 0n);
      const payload = {
        requests: rows.length,
        ok: rows.filter((r) => r.result === "ok").length,
        blocked: rows.filter((r) => r.result === "blocked").length,
        spentMicroUsd: spent.toString(),
        spentUsd: formatUsd(spent),
        tokens: tokens.toString(),
        entries: rows.map((r) => ({
          tsMs: r.tsMs, provider: r.provider, model: r.model, route: r.route, result: r.result,
          tokens: r.totalTokens, costMicroUsd: r.costMicroUsd.toString(), conversationId: r.conversationId ?? null,
        })),
      };
      if (args.flags.json) {
        process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      } else {
        process.stdout.write("Requests: " + String(payload.requests) + " (ok " + String(payload.ok) + ", blocked " + String(payload.blocked) + ")" + "\n");
        process.stdout.write("Spend: " + payload.spentUsd + " USD  tokens=" + payload.tokens + "\n");
        for (const e of payload.entries.slice(-20)) {
          process.stdout.write(String(e.tsMs) + " " + e.result + " " + e.provider + " " + e.model + " " + e.route + " tokens=" + String(e.tokens) + " cost_micro=" + e.costMicroUsd + "\n");
        }
      }
    } finally { ledger.close(); }
    return 0;
  }
  if (args.command === "mcp") {
    const cfg = loadOrThrow(args);
    const ledger = openLedger(cfg);
    const log = new SafeLogger(cfg.logPath);
    try {
      await runMcpStdio(cfg, ledger, log);
    } finally { ledger.close(); }
    return 0;
  }
  if (args.command === "pricing") {
    const cfg = (() => { try { return loadOrThrow(args); } catch { return defaultConfig(); } })();
    const table = loadPriceTable(cfg.pricingFile || undefined);
    if ((args.rest[0] ?? "") === "validate") {
      const errors = validatePriceTable(table);
      if (errors.length) {
        process.stderr.write(errors.join("\n") + "\n");
        return 1;
      }
      process.stdout.write("Price table is valid. Amounts are estimated micro-USD per 1,000,000 tokens and may be overridden." + "\n");
      return 0;
    }
    process.stdout.write("Prices are estimates in micro-USD per 1,000,000 tokens. Override them in the pricing file." + "\n");
    for (const [name, price] of Object.entries(table.models)) {
      process.stdout.write(name + "  prompt=" + price.prompt.toString() + "  completion=" + price.completion.toString() + "\n");
    }
    process.stdout.write("genericRequestMicroUsd=" + table.genericRequestMicroUsd.toString() + "\n");
    return 0;
  }
  process.stderr.write("unknown command: " + args.command + "\n");
  printHelp();
  return 1;
}

const isDirect = (() => {
  const entry = process.argv[1];
  if (!entry) { return false; }
  try { return import.meta.url === pathToFileURL(path.resolve(entry)).href; } catch { return false; }
})();

if (isDirect) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== 0) { process.exit(code); }
  }).catch((err: unknown) => {
    process.stderr.write(String(err) + "\n");
    process.exit(1);
  });
}

export { main, parseArgs, printHelp };
