#!/usr/bin/env node
/**
 * Windows entry point for ZenduCode. No admin, no system install: everything lives under the
 * user's LOCALAPPDATA. `zenducode.cmd` points here with the helper, engine and env paths.
 *
 *   zenducode reset|route|route-ensure|route-stop|route-serve|api|status|ip|doctor|...
 *   zenducode run|mini|serve|... or no argument -> engine
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(SELF_DIR, "zenducode.mjs");
const ENGINE = process.env.ZENDU_ENGINE || path.join(SELF_DIR, "..", "bin", "zenducode.exe");
const MODEL = process.env.ZENDU_MODEL || "opencode/deepseek-v4.1-flash-free";

const HELPERS = new Set([
  "reset", "route", "route-ensure", "ensure-route", "route-stop", "route-serve", "api",
  "status", "ip", "probe", "doctor", "warp", "tunnel", "web", "watch", "history", "clean",
  "env", "settings", "jailbreak", "prompt", "theme", "install", "logo", "banner", "help",
  "version", "--help", "-h", "--version", "-v", "service",
]);

function routeEnv() {
  const env = { ...process.env };
  const result = spawnSync(process.execPath, [LIB, "env"], { encoding: "utf8", env, windowsHide: true });
  if (result.status !== 0 || !result.stdout) return env;
  for (const line of result.stdout.split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith("export ")) continue;
    const at = text.indexOf("=", 7);
    if (at === -1) continue;
    env[text.slice(7, at)] = text.slice(at + 1);
  }
  env.ZENDU_ROUTE_SCRIPT = LIB;
  env.ZENDU_ROUTE_ARGS = "route --quiet";
  return env;
}

function withoutModel(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--model" || arg === "-m") { i++; continue; }
    if (arg.startsWith("--model=") || arg.startsWith("-m=")) continue;
    out.push(arg);
  }
  return out;
}

const argv = process.argv.slice(2);
const cmd = argv[0] || "";
let bin;
let args;
let env = process.env;

if (HELPERS.has(cmd)) {
  bin = process.execPath;
  args = [LIB, ...argv];
} else if (cmd === "pair") {
  bin = process.execPath;
  args = [LIB, "pair", ...argv.slice(1)];
} else if (cmd === "run" || cmd === "mini") {
  bin = ENGINE;
  args = [cmd, "--model", MODEL, ...withoutModel(argv.slice(1))];
  env = routeEnv();
} else if (!cmd) {
  bin = ENGINE;
  args = [];
  env = routeEnv();
} else {
  bin = ENGINE;
  args = argv;
  env = routeEnv();
}

if (!HELPERS.has(cmd) && cmd !== "pair") {
  spawnSync(process.execPath, [LIB, "jailbreak", "sync", "--quiet"], {
    encoding: "utf8",
    env: process.env,
    windowsHide: true,
  });
}
if (!fs.existsSync(bin)) {
  console.error(`missing executable: ${bin}`);
  process.exit(1);
}
const result = spawnSync(bin, args, { stdio: "inherit", env, windowsHide: false });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
