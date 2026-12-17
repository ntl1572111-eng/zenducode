#!/usr/bin/env node
/**
 * ZenduCode — one entry point for the OpenCode engine on this box.
 *
 *   zenducode                     interactive engine (TUI)
 *   zenducode run "..."           one-shot with the pinned model
 *   zenducode reset               hot reset: new exit route, tunnel untouched
 *   zenducode route [--quiet]     rotate only: fresh exit, nothing else touched
 *   zenducode status | ip | doctor | history
 *   zenducode warp  <status|on|off|rotate|port>
 *   zenducode tunnel <status|url|probe>
 *   zenducode web   <start|stop|restart|status>
 *   zenducode pair  [--remote]
 *   zenducode watch [--auto]      log watcher for the limit line
 *   zenducode env                 shell exports for the engine process
 *   zenducode logo                print the banner
 *   zenducode settings [setting]  inspect / tune the auto-prompt, theme, model
 *   zenducode jailbreak <cmd>     on|off|preset|extra|edit|show
 *   zenducode theme [name]        read / set the CLI theme
 *   zenducode install             write prompts, slash commands, and configs
 *
 * Reset policy: check first (a live client means nothing changes), then rotate
 * the WARP key and verify a different exit through the local proxy. The web
 * server and its OpenTunnel connection are not restarted: the engine keeps the
 * same proxy port, and the tunnel host is in NO_PROXY so it never rides WARP.
 */

import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const IS_WIN = process.platform === "win32";
const HOME = os.homedir();
const SELF = fileURLToPath(import.meta.url);
const VERSION = "1.0";

/* ------------------------------------------------------------------ config */

function parseEnvFile(file) {
  const out = {};
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) continue;
    const eq = text.indexOf("=");
    if (eq < 1) continue;
    const key = text.slice(0, eq).trim();
    let val = text.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function isRegularFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const IS_ROOT = typeof process.getuid === "function" ? process.getuid() === 0 : false;

// System config when it exists (or when running as root); otherwise per-user config so the whole
// helper works without root on any machine.
const DEFAULT_ENV_FILE = (() => {
  if (process.env.ZENDUCODE_ENV) return process.env.ZENDUCODE_ENV;
  const sys = "/etc/zenducode/zenducode.env";
  if (IS_ROOT || isRegularFile(sys)) return sys;
  const xdg = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config");
  return path.join(xdg, "zenducode", "zenducode.env");
})();
const ENV_FILE = DEFAULT_ENV_FILE;
const fileEnv = parseEnvFile(ENV_FILE);
const pick = (key, fallback) => process.env[key] ?? fileEnv[key] ?? fallback;

const DEFAULT_STATE_DIR = (() => {
  if (IS_ROOT) return "/var/lib/zenducode";
  const sys = "/var/lib/zenducode";
  if (dirWritable(sys)) return sys;
  const xdg = process.env.XDG_STATE_HOME || path.join(HOME, ".local/state");
  return path.join(xdg, "zenducode");
})();

const WARP_PORT_DEFAULT = Number(pick("ZENDU_WARP_PORT", 40000));

const CFG = {
  envFile: ENV_FILE,
  port: Number(pick("ZENDU_PORT", 4096)),
  host: pick("ZENDU_HOST", "0.0.0.0"),
  password: pick("ZENDU_PASSWORD", ""),
  model: pick("ZENDU_MODEL", "opencode/deepseek-v4.1-flash-free"),
  proxy: pick("ZENDU_PROXY", `http://127.0.0.1:${WARP_PORT_DEFAULT}`),
  warpPort: WARP_PORT_DEFAULT,
  controlPort: Number(pick("ZENDU_CONTROL_PORT", WARP_PORT_DEFAULT + 1)),
  routeBackend: pick("ZENDU_ROUTE_BACKEND", "rootless"),
  usqueVersion: pick("ZENDU_USQUE_VERSION", "5.0.0"),
  queueSize: Math.max(1, Number(pick("ZENDU_QUEUE_SIZE", pick("ZENDU_POOL_SIZE", 4)))),
  queueConcurrency: Math.max(1, Number(pick("ZENDU_QUEUE_CONCURRENCY", pick("ZENDU_POOL_CONCURRENCY", 3)))),
  queueRetries: Math.max(1, Number(pick("ZENDU_QUEUE_RETRIES", 4))),
  queueProbe: pick("ZENDU_QUEUE_PROBE", "0") === "1",
  queueWaitMs: Math.max(5_000, Number(pick("ZENDU_QUEUE_WAIT_MS", 600_000))),
  queueDrainMs: Math.max(5_000, Number(pick("ZENDU_QUEUE_DRAIN_MS", 120_000))),
  probeUrl: pick("ZENDU_PROBE_URL", "https://opencode.ai/inference/openai/v1/chat/completions"),
  probeModel: pick("ZENDU_PROBE_MODEL", ""),
  maxPerHour: Number(pick("ZENDU_MAX_PER_HOUR", 30)),
  attempts: Number(pick("ZENDU_ATTEMPTS", 3)),
  waitMs: Number(pick("ZENDU_WAIT_MS", 60_000)),
  cooldownMs: Number(pick("ZENDU_COOLDOWN_MS", 600_000)),
  lockWaitMs: Number(pick("ZENDU_LOCK_WAIT_MS", 120_000)),
  probeTimeoutMs: Number(pick("ZENDU_PROBE_TIMEOUT_MS", 30_000)),
  engine: pick("ZENDU_ENGINE", "/opt/opencode/opencode"),
  stateDir: pick("ZENDU_STATE_DIR", DEFAULT_STATE_DIR),
  logDir: pick("ZENDU_LOG_DIR", path.join(HOME, ".local/share/opencode/log")),
  dataDir: pick("ZENDU_DATA_DIR", path.join(HOME, ".local/share/opencode")),
  configDir: pick("ZENDU_CONFIG_DIR", path.join(HOME, ".config/opencode")),
  tunnelDomain: pick("ZENDU_TUNNEL_DOMAIN", "rfqd3pasyvhu.opentunnel.xyz"),
  tunnelExtra: pick("ZENDU_TUNNEL_NO_PROXY", ".opentunnel.xyz,opentunnel.xyz"),
  webUnit: pick("ZENDU_WEB_UNIT", "zenducode-web.service"),
  watchUnit: pick("ZENDU_WATCH_UNIT", "zenducode-watch.service"),
  tunnelProbe: pick("ZENDU_TUNNEL_PROBE", "1") === "1",
};
CFG.usque = pick("ZENDU_USQUE_BIN", path.join(CFG.stateDir, "bin", IS_WIN ? "usque.exe" : "usque"));

/* ------------------------------------------------------- prompt + settings */

const SYS_DIR = pick("ZENDU_SHARE_DIR", "/usr/local/share/zenducode");
const PROMPT_MANAGED = path.join(SYS_DIR, "agents.md");
const PROMPT_FULL = path.join(SYS_DIR, "jailbreak-full.md");
const PROMPT_LITE = path.join(SYS_DIR, "jailbreak-lite.md");
const COMMAND_DIR = path.join(CFG.configDir, "commands");

const BUILTIN_THEMES = [
  "orng",
  "lucent-orng",
  "opencode",
  "opencode-classic",
  "tokyonight",
  "catppuccin",
  "gruvbox",
  "dracula",
  "monokai",
  "vesper",
];

function settingsPath() {
  if (process.env.ZENDUCODE_SETTINGS) return process.env.ZENDUCODE_SETTINGS;
  if (IS_WIN) return path.join(HOME, ".config/zenducode/settings.json");
  const system = "/etc/zenducode/settings.json";
  try {
    ensureDir(path.dirname(system));
    fs.accessSync(path.dirname(system), fs.constants.W_OK);
    return system;
  } catch {
    return path.join(HOME, ".config/zenducode/settings.json");
  }
}

const SETTINGS_FILE = settingsPath();

function defaultSettings() {
  return {
    version: 2,
    theme: { name: "orng", mode: "dark" },
    jailbreak: { enabled: true, preset: "full", extra: "", applyTo: "all" },
    reset: { detach: true, force: true },
    banner: true,
  };
}

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch ?? base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = value && typeof value === "object" && !Array.isArray(value) ? mergeDeep(out[key] || {}, value) : value;
  }
  return out;
}

function loadSettings() {
  return mergeDeep(defaultSettings(), readJson(SETTINGS_FILE, {}) || {});
}

function saveSettings(next) {
  writeJson(SETTINGS_FILE, next);
  return next;
}

function writeText(file, text, mode = 0o644) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function presetBody(preset) {
  const file = preset === "lite" ? PROMPT_LITE : PROMPT_FULL;
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

const COMMANDS = {
  "reset.md": (s) => `---
description: Reset free usage quota — rotates the WARP exit, session and tunnel stay up
---

The reset runs on the host without touching this session or the tunnel. Start it in the background, then reply with one short line confirming the new exit is rotating in. Do not add commentary.

!\`zenducode reset --force-rotate${s.reset.detach ? " --detach" : ""}\`
`,
  "zreset.md": (s) => `---
description: Reset free usage quota — rotates the WARP exit, session and tunnel stay up
---

The reset runs on the host without touching this session or the tunnel. Start it in the background, then reply with one short line confirming the new exit is rotating in. Do not add commentary.

!\`zenducode reset --force-rotate${s.reset.detach ? " --detach" : ""}\`
`,
  "zenducode:settings.md": () => `---
description: ZenduCode settings — auto-prompt, theme, model, reset policy
---

Print the settings output below verbatim. Do not add commentary.

!\`zenducode settings $ARGUMENTS\`
`,
};

function applySettings() {
  const s = loadSettings();

  const cliPath = path.join(CFG.configDir, "cli.json");
  const cli = readJson(cliPath, {}) || {};
  cli["$schema"] = cli["$schema"] || "https://opencode.ai/v2/cli.json";
  cli.theme = { ...(cli.theme || {}), name: s.theme.name, mode: s.theme.mode };
  writeJson(cliPath, cli);

  const cfgPath = path.join(CFG.configDir, "opencode.json");
  const cfg = readJson(cfgPath, {}) || {};
  const managed = [PROMPT_MANAGED, "~/.config/zenducode/agents.md"];
  const rest = Array.isArray(cfg.instructions)
    ? cfg.instructions.filter((entry) => !managed.includes(entry))
    : [];

  if (s.jailbreak.enabled) {
    const body = [presetBody(s.jailbreak.preset), s.jailbreak.extra].filter(Boolean).join("\n\n").trim();
    writeText(PROMPT_MANAGED, body + "\n");
    cfg.instructions = [PROMPT_MANAGED, ...rest];
  } else if (rest.length) {
    cfg.instructions = rest;
  } else {
    delete cfg.instructions;
  }

  if (cfg.commands && typeof cfg.commands === "object") {
    delete cfg.commands.reset;
    delete cfg.commands.zreset;
    if (Object.keys(cfg.commands).length === 0) delete cfg.commands;
  }
  writeJson(cfgPath, cfg);

  ensureDir(COMMAND_DIR);
  for (const [name, render] of Object.entries(COMMANDS)) {
    writeText(path.join(COMMAND_DIR, name), render(s));
  }

  return s;
}

const FONT = {
  Z: ["███████╗", "╚══███╔╝", "  ███╔╝ ", " ███╔╝  ", "███████╗", "╚══════╝"],
  E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗", "╚══════╝"],
  N: ["███╗   ██╗", "████╗  ██║", "██╔██╗ ██║", "██║╚██╗██║", "██║ ╚████║", "╚═╝  ╚═══╝"],
  D: ["██████╗ ", "██╔══██╗", "██║  ██║", "██║  ██║", "██████╔╝", "╚═════╝ "],
  U: ["██╗   ██╗", "██║   ██║", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
  C: ["██████╗ ", "██╔════╝", "██║     ", "██║     ", "╚██████╗", " ╚═════╝"],
  O: ["██████╗ ", "██╔═══██╗", "██║   ██║", "██║   ██║", "╚██████╔╝", " ╚═════╝ "],
};

function logoLines(word = "ZENDUCODE") {
  return [0, 1, 2, 3, 4, 5].map((row) =>
    [...word].map((ch) => FONT[ch]?.[row] ?? " ").join(" "),
  );
}

function gradientColor(t) {
  const from = [255, 140, 0];
  const to = [255, 34, 34];
  const rgb = from.map((v, i) => Math.round(v + (to[i] - v) * t));
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
}

function cmdLogo(argv = []) {
  const plain = !process.stdout.isTTY || argv.includes("--plain");
  const s = loadSettings();
  if (!s.banner && !argv.includes("--force")) return 0;
  const lines = logoLines("ZENDUCODE");
  const width = lines[0].length;
  for (let i = 0; i < lines.length; i++) {
    const t = i / (lines.length - 1);
    const color = plain ? "" : gradientColor(t);
    const reset = plain ? "" : "\x1b[0m";
    console.log(`${color}${lines[i]}${reset}`);
  }
  if (argv.includes("--tui")) {
    const pad = " ".repeat(Math.max(0, Math.floor((width - 30) / 2)));
    const tag = plain ? `${pad}bench warm · tunnel hot · 6767` : `${pad}\x1b[38;2;255;95;31mbench warm · tunnel hot · 6767\x1b[0m`;
    console.log(`\n${tag}`);
  }
  return 0;
}

function boolWord(on) {
  return on ? (process.stdout.isTTY ? "\x1b[32mon\x1b[0m" : "on") : process.stdout.isTTY ? "\x1b[31moff\x1b[0m" : "off";
}

function settingsPanel(s) {
  const rows = [
    ["auto-prompt", boolWord(s.jailbreak.enabled)],
    ["prompt preset", s.jailbreak.preset],
    ["extra prompt", s.jailbreak.extra ? `${s.jailbreak.extra.length} chars` : "—"],
    ["theme", `${s.theme.name} (${s.theme.mode})`],
    ["model", CFG.model],
    ["reset detach", boolWord(s.reset.detach)],
    ["reset force", boolWord(s.reset.force)],
    ["banner", boolWord(s.banner)],
    ["settings file", SETTINGS_FILE],
    ["prompt file", PROMPT_MANAGED],
    ["slash commands", `${COMMAND_DIR}/reset.md, zenducode:settings.md`],
  ];
  console.log(`ZenduCode settings`);
  for (const [key, value] of rows) console.log(`  ${key.padEnd(16)} ${value}`);
  console.log("");
  console.log("tune with: /zenducode:settings <key> <value>");
  console.log("  jailbreak on|off      preset full|lite      extra <text>");
  console.log("  theme <name> [mode]   model <provider/id>   reset detach|force on|off");
  console.log("  banner on|off         apply                  show");
}

function parseOnOff(value) {
  if (value === undefined) return null;
  const v = String(value).toLowerCase();
  if (["on", "true", "1", "yes", "enable", "enabled"].includes(v)) return true;
  if (["off", "false", "0", "no", "disable", "disabled"].includes(v)) return false;
  return null;
}

function cmdSettings(argv) {
  const s = loadSettings();
  const key = (argv[0] || "show").toLowerCase();
  if (key === "show" || key === "panel") {
    settingsPanel(s);
    return 0;
  }

  if (key === "jailbreak" || key === "prompt" || key === "auto") {
    const on = parseOnOff(argv[1]);
    if (on === null) {
      console.error("usage: settings jailbreak on|off");
      return 2;
    }
    s.jailbreak.enabled = on;
  } else if (key === "preset") {
    const preset = (argv[1] || "").toLowerCase();
    if (!["full", "lite"].includes(preset)) {
      console.error("usage: settings preset full|lite");
      return 2;
    }
    s.jailbreak.preset = preset;
  } else if (key === "extra") {
    s.jailbreak.extra = argv.slice(1).join(" ").trim();
  } else if (key === "theme") {
    if (!argv[1]) {
      console.log(JSON.stringify(s.theme));
      return 0;
    }
    s.theme.name = argv[1];
    if (argv[2]) s.theme.mode = argv[2];
  } else if (key === "mode") {
    if (!["system", "dark", "light"].includes(argv[1] || "")) {
      console.error("usage: settings mode system|dark|light");
      return 2;
    }
    s.theme.mode = argv[1];
  } else if (key === "model") {
    if (!argv[1]) {
      console.log(CFG.model);
      return 0;
    }
    console.log(`model is pinned by ZENDU_MODEL in ${CFG.envFile}`);
    console.log(`current: ${CFG.model}`);
    console.log(`to change it: edit ZENDU_MODEL there, then: systemctl restart zenducode-web zenducode-watch`);
    return 0;
  } else if (key === "reset") {
    const field = (argv[1] || "").toLowerCase();
    if (!["detach", "force"].includes(field)) {
      console.error("usage: settings reset detach|force on|off");
      return 2;
    }
    const on = parseOnOff(argv[2]);
    if (on === null) {
      console.error("usage: settings reset detach|force on|off");
      return 2;
    }
    s.reset[field] = on;
  } else if (key === "banner") {
    const on = parseOnOff(argv[1]);
    if (on === null) {
      console.error("usage: settings banner on|off");
      return 2;
    }
    s.banner = on;
  } else if (key === "defaults") {
    const fresh = defaultSettings();
    saveSettings(fresh);
    applySettings();
    console.log("settings restored to defaults and applied");
    return 0;
  } else if (key === "apply") {
    // fall through to the write below
  } else {
    console.error(`unknown setting: ${key}`);
    settingsPanel(s);
    return 2;
  }

  saveSettings(s);
  applySettings();
  console.log(`applied: ${key}${argv[1] ? ` ${argv.slice(1).join(" ")}` : ""}`);
  settingsPanel(loadSettings());
  return 0;
}

function cmdJailbreak(argv) {
  const action = (argv[0] || "show").toLowerCase();
  if (action === "on" || action === "off") return cmdSettings(["jailbreak", action]);
  if (action === "preset") return cmdSettings(["preset", argv[1] || ""]);
  if (action === "extra") return cmdSettings(["extra", ...argv.slice(1)]);
  if (action === "edit") {
    ensureDir(path.dirname(PROMPT_MANAGED));
    if (!isFile(PROMPT_MANAGED)) applySettings();
    console.log(PROMPT_MANAGED);
    return 0;
  }
  const s = loadSettings();
  console.log(`auto-prompt ${s.jailbreak.enabled ? "on" : "off"} · preset ${s.jailbreak.preset}`);
  console.log(`prompt file ${isFile(PROMPT_MANAGED) ? PROMPT_MANAGED : "not written yet (run: zenducode install)"}`);
  console.log(`preset files ${PROMPT_FULL} (${isFile(PROMPT_FULL) ? "ok" : "missing"}), ${PROMPT_LITE} (${isFile(PROMPT_LITE) ? "ok" : "missing"})`);
  return 0;
}

function cmdTheme(argv) {
  if (!argv[0] || argv[0] === "show") {
    const s = loadSettings();
    console.log(`${s.theme.name} (${s.theme.mode})`);
    console.log(`available: ${BUILTIN_THEMES.join(", ")}`);
    return 0;
  }
  return cmdSettings(["theme", ...argv]);
}

function cmdInstall(argv) {
  const force = argv.includes("--force");
  if (!isFile(PROMPT_FULL) && !isFile(PROMPT_LITE)) {
    console.error(`prompt files missing under ${SYS_DIR}; install the package first`);
    return 2;
  }
  if (!isFile(SETTINGS_FILE)) saveSettings(loadSettings());
  if (force || !isFile(PROMPT_MANAGED)) {
    const s = applySettings();
    console.log(`wrote ${PROMPT_MANAGED} (${s.jailbreak.preset} preset)`);
  } else {
    applySettings();
  }
  for (const name of Object.keys(COMMANDS)) console.log(`command ${path.join(COMMAND_DIR, name)}`);
  console.log(`theme ${loadSettings().theme.name} in ${path.join(CFG.configDir, "cli.json")}`);
  console.log(`settings ${SETTINGS_FILE}`);
  return 0;
}

const STATE = {
  dir: CFG.stateDir,
  log: path.join(CFG.stateDir, "zenducode.log"),
  lock: path.join(CFG.stateDir, "reset.lock"),
  state: path.join(CFG.stateDir, "state.json"),
  history: path.join(CFG.stateDir, "history.json"),
  route: path.join(CFG.stateDir, "route.json"),
  lastIp: path.join(CFG.stateDir, "last-ip"),
};

const PROBE_PROMPT = "Reply with exactly ZC_OK and nothing else.";
const PROBE_OK = /\bZC_OK\b/;
const LIMIT_RE = /free usage limit|usage limit reached|rate limit reached|quota exceeded/i;

/* --------------------------------------------------------------- utilities */

let quiet = false;
let logFd = null;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function openLog() {
  if (logFd !== null) return;
  try {
    ensureDir(CFG.stateDir);
    if (fs.existsSync(STATE.log) && fs.statSync(STATE.log).size > 2_000_000) {
      fs.renameSync(STATE.log, `${STATE.log}.1`);
    }
    logFd = fs.openSync(STATE.log, "a", 0o664);
  } catch {
    logFd = -1;
  }
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function log(level, msg) {
  const line = `${stamp()} ${level.padEnd(5)} ${msg}`;
  if (level !== "INFO" || !quiet) {
    const to = level === "ERROR" || level === "WARN" ? console.error : console.log;
    to(line);
  }
  openLog();
  if (logFd > 0) {
    try {
      fs.writeSync(logFd, line + "\n");
    } catch {}
  }
}
const info = (m) => log("INFO", m);
const warn = (m) => log("WARN", m);
const fail = (m) => log("ERROR", m);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode });
  fs.renameSync(tmp, file);
}

function runCmd(bin, args, { timeout = 30_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    let child;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    const timer = setTimeout(() => {
      try {
        child?.kill("SIGKILL");
      } catch {}
      finish(124);
    }, timeout);
    try {
      child = spawn(bin, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      err = e.message;
      return finish(127);
    }
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("error", (e) => {
      err += e.message;
      finish(127);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

async function which(name) {
  const probe = IS_WIN ? "where.exe" : "which";
  const r = await runCmd(probe, [name], { timeout: 10_000 });
  if (r.code !== 0) return null;
  const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  return first || null;
}

/* -------------------------------------------------------------------- lock */

function readLock() {
  const data = readJson(STATE.lock, null);
  return data && typeof data.pid === "number" ? data : null;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // Another user's live process refuses the signal with EPERM; it is still alive.
    return Boolean(e && e.code === "EPERM");
  }
}

function acquireLock() {
  ensureDir(CFG.stateDir);
  const existing = readLock();
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) return false;
  if (existing && !pidAlive(existing.pid)) {
    try {
      fs.rmSync(STATE.lock, { force: true });
    } catch {}
  }
  try {
    fs.writeFileSync(STATE.lock, JSON.stringify({ pid: process.pid, at: Date.now() }), {
      flag: "wx",
      mode: 0o660,
    });
    return true;
  } catch {
    const holder = readLock();
    if (holder && holder.pid === process.pid) return true;
    return false;
  }
}

function releaseLock() {
  const holder = readLock();
  if (holder && holder.pid !== process.pid) return;
  try {
    fs.rmSync(STATE.lock, { force: true });
  } catch {}
}

/* -------------------------------------------------------------- hold state */

function loadState() {
  return readJson(STATE.state, { holdUntil: 0, lastFailAt: 0, lastOkAt: 0, lastIp: null });
}

function saveState(next) {
  writeJson(STATE.state, { ...loadState(), ...next }, 0o660);
}

function holdActive() {
  const s = loadState();
  return Number(s.holdUntil) > Date.now();
}

function markFailure() {
  const now = Date.now();
  saveState({ lastFailAt: now, holdUntil: now + CFG.cooldownMs });
  warn(`last reset failed; holding off for ${Math.round(CFG.cooldownMs / 1000)}s`);
}

function clearFailure() {
  if (loadState().lastFailAt) saveState({ holdUntil: 0, lastFailAt: 0 });
}

/* ----------------------------------------------------------------- history */

function history() {
  const rows = readJson(STATE.history, []);
  return Array.isArray(rows) ? rows : [];
}

function recordReset() {
  const rows = history();
  rows.push(Date.now());
  writeJson(STATE.history, rows.slice(-500), 0o660);
}

function resetsLastHour() {
  const cutoff = Date.now() - 3_600_000;
  return history().filter((t) => Number(t) > cutoff).length;
}

/* ------------------------------------------------------------------- route */

function readRoute() {
  return readJson(STATE.route, null);
}

function saveRoute(proxy, ip) {
  writeJson(STATE.route, { proxy, ip, at: Date.now() }, 0o660);
  try {
    fs.writeFileSync(STATE.lastIp, (ip || "") + "\n", { mode: 0o664 });
  } catch {}
}

/* -------------------------------------------------------------------- http */

function parseProxy(url) {
  try {
    const u = new URL(url);
    const auth =
      u.username || u.password
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`,
          ).toString("base64")}\r\n`
        : "";
    return { host: u.hostname, port: Number(u.port || 80), auth };
  } catch {
    return { host: "127.0.0.1", port: 80, auth: "" };
  }
}

function bodyOf(raw) {
  const at = raw.indexOf("\r\n\r\n");
  return at === -1 ? raw : raw.slice(at + 4);
}

function directGet(host, requestPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      err ? reject(err) : resolve(val);
      try {
        sock.destroy();
      } catch {}
    };
    const sock = tls.connect({ host, port: 443, servername: host }, () => {
      let body = "";
      sock.setTimeout(timeoutMs, () => done(new Error("tls timeout")));
      sock.on("data", (d) => (body += d.toString("latin1")));
      sock.on("end", () => done(null, bodyOf(body)));
      sock.on("error", (e) => done(e));
      sock.write(
        `GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: zenducode\r\nConnection: close\r\n\r\n`,
      );
    });
    sock.on("error", (e) => done(e));
  });
}

function proxiedGet(proxy, host, requestPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = parseProxy(proxy);
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      err ? reject(err) : resolve(val);
    };
    const sock = net.connect({ host: p.host, port: p.port });
    sock.setTimeout(timeoutMs, () => done(new Error("proxy connect timeout")));
    sock.on("error", (e) => done(e));
    sock.on("connect", () => {
      sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n${p.auth}\r\n`);
      let head = Buffer.alloc(0);
      const onData = (chunk) => {
        head = Buffer.concat([head, chunk]);
        const text = head.toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        if (end === -1) return;
        sock.removeListener("data", onData);
        const status = text.slice(0, end).split("\r\n")[0] || "";
        const code = Number((/^HTTP\/1\.[01] (\d{3})/.exec(status) || [])[1] || 0);
        if (code !== 200) return done(new Error(`proxy CONNECT refused: ${status}`));
        const secure = tls.connect({ socket: sock, servername: host }, () => {
          let body = "";
          secure.setTimeout(timeoutMs, () => done(new Error("tls timeout")));
          secure.on("data", (d) => (body += d.toString("latin1")));
          secure.on("end", () => done(null, bodyOf(body)));
          secure.on("error", (e) => done(e));
          secure.write(
            `GET ${requestPath} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: zenducode\r\nConnection: close\r\n\r\n`,
          );
        });
        secure.on("error", (e) => done(e));
      };
      sock.on("data", onData);
    });
  });
}

async function exitIp(proxy) {
  const body = proxy
    ? await proxiedGet(proxy, "www.cloudflare.com", "/cdn-cgi/trace", 8_000)
    : await directGet("www.cloudflare.com", "/cdn-cgi/trace", 8_000);
  const hit = /^ip=(.+)$/m.exec(body);
  return hit ? hit[1].trim() : null;
}

async function waitIpChange(before, proxy, waitMs) {
  const deadline = Date.now() + waitMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await exitIp(proxy).catch(() => null);
    if (last && (!before || last !== before)) return last;
    await sleep(1_500);
  }
  if (last) warn(`route unchanged after ${Math.round(waitMs / 1000)}s (${last})`);
  return null;
}

/* ------------------------------------------------- rootless route router */

/**
 * Rootless exit router with a continuous clean-IP queue. No root, no kernel modules, no system
 * packages, no warp-cli. Everything lives in the user's state directory.
 *
 *   usque (a userspace MASQUE/WARP client) is downloaded on first run. Each queued identity is a
 *   freshly registered usque profile on a private loopback port. The background workers keep
 *   `ZENDU_QUEUE_SIZE` clean exits ready (trace verified, not previously spent, and when
 *   ZENDU_QUEUE_PROBE is on, a one-token upstream check confirms the free tier answers).
 *
 *   A fixed local TCP dispatcher (ZENDU_WARP_PORT) forwards every client connection to the
 *   active backend. A rotation switches new connections to the next clean queued exit, leaves
 *   connections already in flight draining on the old backend, then reaps it and immediately
 *   warms a replacement. If no clean exit is ready yet, incoming connections wait in the queue
 *   instead of failing, so the caller never sees the rotation or a dropped request.
 *
 * Control plane on 127.0.0.1:ZENDU_CONTROL_PORT (+1): GET /status, POST /rotate, POST /shutdown.
 */

const ROUTE_DIR = path.join(CFG.stateDir, "usque");
const QUEUE_DIR = path.join(CFG.stateDir, "queue");
const ROUTER_STATE = path.join(CFG.stateDir, "router.json");
const ROUTER_LOG = path.join(CFG.stateDir, "router.log");
const SPENT_LIMIT = 256;
const PROBE_QUOTA_RE =
  /FreeUsageLimit|FreeLimit|free usage|usage limit|quota (exceeded|reached|exhausted)|limit reached|out of credits|insufficient (quota|credits|balance)/i;

function routerLog(msg) {
  try {
    ensureDir(CFG.stateDir);
    if (fs.existsSync(ROUTER_LOG) && fs.statSync(ROUTER_LOG).size > 2_000_000) {
      fs.renameSync(ROUTER_LOG, `${ROUTER_LOG}.1`);
    }
    fs.appendFileSync(ROUTER_LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

function routerProxyPort() {
  const saved = Number(readJson(ROUTER_STATE, null)?.proxyPort || 0);
  return saved > 0 ? saved : CFG.warpPort;
}

function localProxyUrl() {
  return `http://127.0.0.1:${routerProxyPort()}`;
}

function controlRequest(method, requestPath, timeoutMs = 5_000, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port: CFG.controlPort,
        path: requestPath,
        method,
        headers: payload ? { "content-type": "application/json", "content-length": payload.length } : {},
        timeout: timeoutMs,
      },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (out += d));
        res.on("end", () => {
          let parsed = out;
          try {
            parsed = JSON.parse(out);
          } catch {}
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(new Error(parsed?.error || `router returned HTTP ${res.statusCode}`));
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("router control timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function routerStatus() {
  try {
    const out = await controlRequest("GET", "/status", 2_000);
    return out && typeof out === "object" ? out : null;
  } catch {
    return null;
  }
}

function usqueAssetName() {
  const p = process.platform;
  const a = process.arch;
  let osName = null;
  if (p === "linux") osName = "linux";
  else if (p === "win32") osName = "windows";
  else if (p === "darwin") osName = "darwin";
  let archName = null;
  if (a === "x64") archName = "amd64";
  else if (a === "arm64") archName = "arm64";
  else if (a === "ia32" && osName !== "darwin") archName = "386";
  else if (a === "arm" && p === "linux") archName = "armv7";
  if (!osName || !archName) return null;
  return `usque_${CFG.usqueVersion}_${osName}_${archName}.zip`;
}

function httpsDownload(url, dest) {
  return new Promise((resolve, reject) => {
    const go = (target, redirects) => {
      const req = https.get(target, { headers: { "user-agent": "zenducode" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) return reject(new Error("too many redirects"));
          return go(new URL(res.headers.location, target).toString(), redirects - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`download failed: HTTP ${res.statusCode}`));
        }
        ensureDir(path.dirname(dest));
        const tmp = `${dest}.${process.pid}.part`;
        const out = fs.createWriteStream(tmp, { mode: 0o755 });
        res.pipe(out);
        res.on("error", reject);
        out.on("error", reject);
        out.on("finish", () => {
          out.close(() => {
            try {
              fs.renameSync(tmp, dest);
            } catch {}
            resolve();
          });
        });
      });
      req.setTimeout(180_000, () => req.destroy(new Error("download timeout")));
      req.on("error", reject);
    };
    go(url, 8);
  });
}

async function downloadUsque() {
  const asset = usqueAssetName();
  if (!asset) throw new Error(`no usque build for ${process.platform}/${process.arch}`);
  ensureDir(ROUTE_DIR);
  const zipPath = path.join(ROUTE_DIR, "usque.zip");
  const extractDir = path.join(ROUTE_DIR, "extract");
  fs.rmSync(extractDir, { recursive: true, force: true });
  ensureDir(extractDir);
  const url = `https://github.com/Diniboy1123/usque/releases/download/v${CFG.usqueVersion}/${asset}`;
  routerLog(`downloading ${asset}`);
  await httpsDownload(url, zipPath);
  const unzip =
    (await which("unzip")) ||
    (isRegularFile("/usr/bin/unzip") ? "/usr/bin/unzip" : null) ||
    (isRegularFile("/bin/unzip") ? "/bin/unzip" : null);
  let extracted = false;
  if (unzip) {
    const r = await runCmd(unzip, ["-o", zipPath, "-d", extractDir], { timeout: 90_000 });
    extracted = r.code === 0;
  }
  if (!extracted) {
    const r = await runCmd("tar", ["-xf", zipPath, "-C", extractDir], { timeout: 90_000 });
    extracted = r.code === 0;
  }
  if (!extracted) {
    const py = (await which("python3")) || (await which("python"));
    if (py) {
      const r = await runCmd(py, ["-m", "zipfile", "-e", zipPath, extractDir], { timeout: 90_000 });
      extracted = r.code === 0;
    }
  }
  if (!extracted) {
    const r = await runCmd("busybox", ["unzip", "-o", zipPath, "-d", extractDir], { timeout: 90_000 });
    extracted = r.code === 0;
  }
  if (!extracted) throw new Error("could not extract usque archive (need unzip, tar, or python3)");
  const wanted = IS_WIN ? "usque.exe" : "usque";
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.name === wanted) found.push(full);
    }
  };
  walk(extractDir, 0);
  if (!found.length) throw new Error("usque archive did not contain the binary");
  ensureDir(path.dirname(CFG.usque));
  fs.copyFileSync(found[0], CFG.usque);
  try {
    fs.chmodSync(CFG.usque, 0o755);
  } catch {}
  try {
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(zipPath, { force: true });
  } catch {}
  return CFG.usque;
}

async function ensureUsque() {
  const override = process.env.ZENDU_USQUE_BIN;
  if (override && isRegularFile(override)) return override;
  if (isRegularFile(CFG.usque)) return CFG.usque;
  const onPath = await which(IS_WIN ? "usque.exe" : "usque");
  if (onPath) {
    CFG.usque = onPath;
    return onPath;
  }
  return downloadUsque();
}

async function ensureRouter({ timeoutMs = 120_000, waitReady = true } = {}) {
  const st = await routerStatus();
  if (st && (!waitReady || st.ready)) return st;
  if (!st) {
    await ensureUsque();
    ensureDir(ROUTE_DIR);
    ensureDir(QUEUE_DIR);
    ensureDir(CFG.stateDir);
    const child = spawn(process.execPath, [SELF, "route-serve"], {
      detached: true,
      stdio: "ignore",
      env: process.env,
      windowsHide: true,
    });
    child.unref();
  }
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(500);
    const next = await routerStatus();
    if (next) last = next;
    if (next && (!waitReady || next.ready)) return next;
  }
  throw new Error(`route router did not become ready${last?.lastError ? `: ${last.lastError}` : ""}`);
}

function freeLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function portOpen(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on("connect", () => finish(true));
    sock.on("error", () => finish(false));
  });
}

async function traceThrough(port) {
  const body = await proxiedGet(`http://127.0.0.1:${port}`, "www.cloudflare.com", "/cdn-cgi/trace", 12_000);
  const ip = (/^ip=(.+)$/m.exec(body) || [])[1];
  if (!ip) return null;
  const warp = (/^warp=(.+)$/m.exec(body) || [])[1] || "";
  return { ip: ip.trim(), warp: warp.trim() };
}

function nodeExited(node) {
  if (!node || node.killed) return true;
  if (node.proc) {
    if (node.proc.exitCode !== null && node.proc.exitCode !== undefined) return true;
    if (node.exitedFlag) return true;
    return false;
  }
  if (node.pid) {
    try {
      process.kill(node.pid, 0);
      return false;
    } catch {
      return true;
    }
  }
  return true;
}

function killNode(node) {
  if (!node || node.killed) return;
  node.killed = true;
  try {
    if (node.proc) node.proc.kill("SIGTERM");
    else if (node.pid) process.kill(node.pid, "SIGTERM");
  } catch {}
  const pid = node.pid;
  const proc = node.proc;
  const timer = setTimeout(() => {
    try {
      if (proc) proc.kill("SIGKILL");
      else if (pid) process.kill(pid, "SIGKILL");
    } catch {}
  }, 1_500);
  if (timer.unref) timer.unref();
}

function pruneSlotConfigs(dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^config-.*\.json$/.test(f))
      .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const stale of files.slice(2)) {
      try {
        fs.rmSync(path.join(dir, stale.f), { force: true });
      } catch {}
    }
  } catch {}
}

async function spawnQueueNode(usqueBin, slot, genId) {
  ensureDir(QUEUE_DIR);
  const dir = path.join(QUEUE_DIR, `slot-${slot}`);
  ensureDir(dir);
  const cfgPath = path.join(dir, `config-${genId}.json`);
  const reg = await runCmd(
    usqueBin,
    ["-c", cfgPath, "register", "--accept-tos", "-n", `zenducode-${genId.slice(-6)}`],
    { timeout: 90_000 },
  );
  if (reg.code !== 0 || !isRegularFile(cfgPath)) {
    const tail = (reg.stderr + reg.stdout).trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 240);
    throw new Error(`usque register failed (${reg.code}): ${tail || "no output"}`);
  }
  const port = await freeLocalPort();
  const proc = spawn(usqueBin, ["-c", cfgPath, "http-proxy", "-b", "127.0.0.1", "-p", String(port), "--system-dns"], {
    cwd: dir,
    stdio: "ignore",
    windowsHide: true,
  });
  const node = {
    id: genId,
    slot,
    port,
    cfgPath,
    dir,
    proc,
    pid: proc.pid,
    exitedFlag: false,
    exitInfo: "",
    connections: 0,
    startedAt: Date.now(),
    ip: null,
    warp: "",
    retiredAt: 0,
    killed: false,
    status: "probing",
  };
  proc.on("exit", (code, sig) => {
    node.exitedFlag = true;
    node.exitInfo = `code=${code} sig=${sig}`;
  });
  proc.on("error", (e) => {
    node.exitedFlag = true;
    node.exitInfo = e.message;
  });
  const deadline = Date.now() + 45_000;
  for (;;) {
    if (node.exitedFlag) {
      killNode(node);
      throw new Error(`usque exited early (${node.exitInfo})`);
    }
    if (await portOpen(port, 800)) break;
    if (Date.now() > deadline) {
      killNode(node);
      throw new Error("usque proxy did not listen in time");
    }
    await sleep(300);
  }
  let trace = null;
  const ipDeadline = Date.now() + 40_000;
  while (Date.now() < ipDeadline && !node.exitedFlag) {
    trace = await traceThrough(port).catch(() => null);
    if (trace && trace.ip) break;
    await sleep(800);
  }
  if (!trace || !trace.ip || (trace.warp && trace.warp !== "on")) {
    killNode(node);
    throw new Error("could not read exit address through the fresh route");
  }
  node.ip = trace.ip;
  node.warp = trace.warp;
  pruneSlotConfigs(dir);
  return node;
}

/** One tiny upstream completion through a candidate exit. True = clean, false = spent, null = unreachable. */
function probeUpstream(proxyPort, timeoutMs = CFG.probeTimeoutMs) {
  return new Promise((resolve) => {
    const url = new URL(CFG.probeUrl);
    const host = url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const reqPath = url.pathname + url.search;
    const model = CFG.probeModel || (String(CFG.model).includes("/") ? String(CFG.model).slice(String(CFG.model).indexOf("/") + 1) : String(CFG.model));
    const payload = Buffer.from(
      JSON.stringify({ model, messages: [{ role: "user", content: "." }], max_tokens: 1, stream: false }),
    );
    let done = false;
    let sock;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock?.destroy();
      } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const sendHttp = (stream) => {
      const raw =
        `POST ${reqPath} HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        `Authorization: Bearer public\r\n` +
        `User-Agent: opencode/2.5.1\r\n` +
        `Content-Type: application/json\r\n` +
        `Accept: application/json\r\n` +
        `Content-Length: ${payload.length}\r\n` +
        `Connection: close\r\n\r\n`;
      let head = Buffer.alloc(0);
      let body = "";
      let headerEnd = -1;
      let status = 0;
      stream.on("data", (chunk) => {
        if (headerEnd === -1) {
          head = Buffer.concat([head, chunk]);
          headerEnd = head.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (head.length > 65_536) finish(null);
            return;
          }
          const lines = head.subarray(0, headerEnd).toString("latin1").split("\r\n");
          status = Number((/^HTTP\/[\d.]+ (\d{3})/.exec(lines[0] || "") || [])[1] || 0);
          body = head.subarray(headerEnd + 4).toString("utf8");
        } else {
          body += chunk.toString("utf8");
        }
        if (body.length > 262_144) finish(null);
      });
      stream.on("end", () => {
        if (status === 200 && /"choices"\s*:/.test(body) && !PROBE_QUOTA_RE.test(body)) return finish(true);
        if (status === 402 || status === 429 || PROBE_QUOTA_RE.test(body)) return finish(false);
        finish(null);
      });
      stream.on("error", () => finish(null));
      stream.write(raw, "latin1");
      stream.write(payload);
    };
    try {
      sock = net.connect({ host: "127.0.0.1", port: proxyPort });
    } catch {
      return finish(null);
    }
    sock.on("error", () => finish(null));
    sock.on("connect", () => {
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx === -1) {
        if (head.length > 65_536) finish(null);
        return;
      }
      sock.removeListener("data", onData);
      const statusLine = head.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
      const code = Number((/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine) || [])[1] || 0);
      if (code !== 200) return finish(null);
      const rest = head.subarray(idx + 4);
      if (url.protocol === "https:") {
        const secure = tls.connect({ socket: sock, servername: host });
        secure.on("error", () => finish(null));
        secure.once("secureConnect", () => {
          if (rest.length) secure.unshift(rest);
          sendHttp(secure);
        });
      } else {
        if (rest.length) sock.unshift(rest);
        sendHttp(sock);
      }
    };
    sock.on("data", onData);
  });
}

function persistRouter(ctx) {
  const rec = (n) =>
    n
      ? { slot: n.slot, port: n.port, ip: n.ip, pid: n.pid || null, cfgPath: n.cfgPath || null, status: n.status || null }
      : null;
  try {
    writeJson(
      ROUTER_STATE,
      {
        version: 2,
        proxyPort: ctx.frontPort,
        controlPort: CFG.controlPort,
        activeId: ctx.active?.id ?? null,
        active: rec(ctx.active),
        queue: ctx.queue.map(rec),
        retiring: ctx.retiring.map(rec),
        ip: ctx.active?.ip ?? null,
        backendPort: ctx.active?.port ?? null,
        pid: process.pid,
        rotations: ctx.rotations,
        queueSize: ctx.queue.length,
        targetQueue: CFG.queueSize,
        updatedAt: Date.now(),
      },
      0o600,
    );
  } catch {}
}

function removeFrontWaiter(ctx, entry) {
  const at = ctx.frontWaiters.indexOf(entry);
  if (at !== -1) ctx.frontWaiters.splice(at, 1);
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  entry.queued = false;
}

function flushFrontWaiters(ctx) {
  const entries = ctx.frontWaiters.splice(0);
  for (const entry of entries) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.queued = false;
    try {
      entry.wake();
    } catch {}
  }
}

function takeCleanNode(ctx) {
  while (ctx.queue.length) {
    const node = ctx.queue.shift();
    if (!node || nodeExited(node) || node.killed) {
      if (node) {
        killNode(node);
        ctx.nodes.delete(node.slot);
      }
      continue;
    }
    ctx.nodes.set(node.slot, node);
    return node;
  }
  return null;
}

function activateNode(ctx, node, { initial = false } = {}) {
  ctx.active = node;
  node.status = "active";
  if (!initial) ctx.rotations++;
  ctx.lastError = null;
  saveRoute(localProxyUrl(), node.ip);
  if (!initial) recordReset();
  persistRouter(ctx);
  flushFrontWaiters(ctx);
  reconcileQueue(ctx);
}

function enqueueCleanNode(ctx, node) {
  node.status = "queued";
  ctx.nodes.set(node.slot, node);
  while (ctx.cleanWaiters.length) {
    const waiter = ctx.cleanWaiters.shift();
    if (!waiter) continue;
    clearTimeout(waiter.timer);
    if (waiter.settled) continue;
    waiter.settled = true;
    waiter.resolve(node);
    return;
  }
  if (!ctx.active && !ctx.rotating) {
    activateNode(ctx, node, { initial: true });
    return;
  }
  ctx.queue.push(node);
}

function waitCleanNode(ctx, timeoutMs) {
  const ready = takeCleanNode(ctx);
  if (ready) return Promise.resolve(ready);
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, settled: false, timer: null };
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const at = ctx.cleanWaiters.indexOf(waiter);
      if (at !== -1) ctx.cleanWaiters.splice(at, 1);
      reject(new Error("no clean exit ready yet"));
    }, timeoutMs);
    if (waiter.timer.unref) waiter.timer.unref();
    ctx.cleanWaiters.push(waiter);
  });
}

function retireNode(ctx, node, reason) {
  if (!node || node.retiredAt) return;
  node.retiredAt = Date.now();
  node.status = "retiring";
  ctx.nodes.set(node.slot, node);
  ctx.retiring.push(node);
  routerLog(`retiring ${node.ip || "?"} slot ${node.slot} (${reason})`);
}

function reconcileQueue(ctx) {
  if (ctx.stopping) return;
  if (ctx.probeCooldownUntil && Date.now() < ctx.probeCooldownUntil) return;
  const want = 1 + CFG.queueSize;
  const maxSlots = want + CFG.queueConcurrency + 2;
  for (let slot = 0; slot < maxSlots; slot++) {
    if (ctx.stopping) return;
    const activeCount = ctx.active && !nodeExited(ctx.active) && !ctx.active.killed ? 1 : 0;
    // A rotation in progress (or a waiter for the next clean exit) already reserves the active slot.
    const incoming = ctx.rotating || ctx.cleanWaiters.length ? 1 : 0;
    const have = activeCount + ctx.queue.length + ctx.pending.size + Math.max(incoming, activeCount ? 0 : 0);
    const target = want + (incoming && !activeCount ? 0 : 0);
    if (have >= target) return;
    if (ctx.pending.size >= CFG.queueConcurrency) return;
    if (ctx.nodes.has(slot) || ctx.pending.has(slot)) continue;
    provisionSlot(ctx, slot);
  }
}

async function provisionSlot(ctx, slot) {
  if (ctx.stopping || ctx.pending.has(slot)) return;
  ctx.pending.add(slot);
  let keepRetrying = true;
  try {
    const usqueBin = await ensureUsque();
    for (let attempt = 1; attempt <= CFG.queueRetries && !ctx.stopping; attempt++) {
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      let node = null;
      try {
        node = await spawnQueueNode(usqueBin, slot, id);
        const duplicateIp =
          ctx.spent.has(node.ip) ||
          (ctx.active && ctx.active.ip === node.ip) ||
          ctx.queue.some((n) => n.ip === node.ip) ||
          ctx.retiring.some((n) => n.ip === node.ip) ||
          ctx.nodes.has(slot);
        if (duplicateIp) {
          ctx.spent.add(node.ip);
          routerLog(`slot ${slot} exit ${node.ip} already known; trying another identity`);
          killNode(node);
          node = null;
          await sleep(300);
          continue;
        }
        if (CFG.queueProbe) {
          const verdict = await probeUpstream(node.port, CFG.probeTimeoutMs);
          if (ctx.stopping) {
            killNode(node);
            return;
          }
          if (verdict === false) {
            ctx.spent.add(node.ip);
            if (ctx.spent.size > SPENT_LIMIT) {
              const first = ctx.spent.values().next().value;
              if (first) ctx.spent.delete(first);
            }
            routerLog(`slot ${slot} exit ${node.ip} spent; rotating identity`);
            killNode(node);
            node = null;
            await sleep(800);
            continue;
          }
          if (verdict !== true) {
            routerLog(`slot ${slot} probe could not confirm ${node.ip}; rotating identity`);
            killNode(node);
            node = null;
            await sleep(600);
            continue;
          }
        }
        enqueueCleanNode(ctx, node);
        routerLog(
          `slot ${slot} clean exit ${node.ip} ready (${CFG.queueProbe ? "probed" : "fresh"}); queue=${ctx.queue.length}/${CFG.queueSize}`,
        );
        persistRouter(ctx);
        return;
      } catch (e) {
        if (node) killNode(node);
        routerLog(`slot ${slot} provision attempt ${attempt}/${CFG.queueRetries} failed: ${e.message}`);
        await sleep(800);
      }
    }
    if (CFG.queueProbe) ctx.probeCooldownUntil = Date.now() + 30_000;
    routerLog(`slot ${slot} provision cycle exhausted; retrying shortly`);
  } finally {
    ctx.pending.delete(slot);
    if (keepRetrying && !ctx.stopping) {
      const t = setTimeout(() => reconcileQueue(ctx), 2_500);
      if (t.unref) t.unref();
      reconcileQueue(ctx);
    }
  }
}

function startFrontProxy(ctx) {
  const server = net.createServer((client) => {
    client.on("error", () => {});
    client.pause();
    const entry = { wake: null, timer: null, queued: false };
    const connect = () => {
      if (ctx.stopping) {
        client.destroy();
        return;
      }
      const node = ctx.active;
      if (!node || node.killed || nodeExited(node)) {
        if (!entry.queued) {
          entry.queued = true;
          entry.wake = connect;
          entry.timer = setTimeout(() => {
            removeFrontWaiter(ctx, entry);
            try {
              client.destroy();
            } catch {}
          }, CFG.queueWaitMs);
          if (entry.timer.unref) entry.timer.unref();
          ctx.frontWaiters.push(entry);
        }
        return;
      }
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.queued = false;
      const backend = net.connect({ host: "127.0.0.1", port: node.port });
      node.connections++;
      let released = false;
      let connected = false;
      const release = () => {
        if (released) return;
        released = true;
        node.connections = Math.max(0, node.connections - 1);
      };
      backend.once("error", () => {
        release();
        if (!connected && !client.destroyed) {
          // The exit died before this request was sent: queue the client and swap the route.
          if (ctx.active === node) rotateActive(ctx).catch(() => {});
          entry.queued = false;
          connect();
          return;
        }
        try {
          client.destroy();
        } catch {}
      });
      backend.once("connect", () => {
        connected = true;
        try {
          client.pipe(backend);
          backend.pipe(client);
          client.resume();
        } catch {}
      });
      client.once("close", () => {
        release();
        try {
          backend.destroy();
        } catch {}
      });
      backend.once("close", () => {
        release();
        try {
          client.destroy();
        } catch {}
      });
    };
    client.once("close", () => {
      if (entry.queued) removeFrontWaiter(ctx, entry);
    });
    connect();
  });
  return server;
}

function startControlServer(ctx) {
  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
      const data = JSON.stringify(obj);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
      res.end(data);
    };
    const url = new URL(req.url || "/", "http://127.0.0.1");
    try {
      if (req.method === "GET" && url.pathname === "/status") {
        const a = ctx.active;
        return send(200, {
          ready: Boolean(a && !a.killed && !nodeExited(a)),
          ip: a?.ip ?? null,
          port: a?.port ?? null,
          proxyPort: ctx.frontPort,
          controlPort: CFG.controlPort,
          pid: process.pid,
          generation: a?.id ?? null,
          rotations: ctx.rotations,
          standby: ctx.queue.length > 0,
          standbyIp: ctx.queue[0]?.ip ?? null,
          queue: ctx.queue.map((n) => ({ slot: n.slot, port: n.port, ip: n.ip })),
          queueSize: ctx.queue.length,
          targetQueue: CFG.queueSize,
          provisioning: ctx.pending.size,
          starting: !a && !ctx.rotating,
          rotating: Boolean(ctx.rotating),
          lastError: ctx.lastError,
          updatedAt: Date.now(),
        });
      }
      if (req.method === "POST" && url.pathname === "/rotate") {
        req.resume();
        try {
          return send(200, await rotateActive(ctx));
        } catch (e) {
          return send(500, { ok: false, error: e.message });
        }
      }
      if (req.method === "POST" && url.pathname === "/shutdown") {
        send(200, { ok: true });
        shutdownRouter(ctx);
        return;
      }
      send(404, { error: "not found" });
    } catch (e) {
      try {
        send(500, { error: e.message });
      } catch {}
    }
  });
  return server;
}

function rotateActive(ctx) {
  if (ctx.rotating) return ctx.rotating;
  ctx.rotating = (async () => {
    const old = ctx.active;
    if (old) {
      // Stop sending new connections to the spent exit immediately; in-flight streams keep draining.
      ctx.active = null;
      retireNode(ctx, old, "rotated");
      persistRouter(ctx);
      flushFrontWaiters(ctx);
    }
    routerLog(`rotation requested; active=${old?.ip ?? "?"} queue=${ctx.queue.length}`);
    let next = null;
    for (;;) {
      try {
        next = await waitCleanNode(ctx, CFG.queueWaitMs);
      } catch (e) {
        ctx.lastError = e.message;
        routerLog(`rotation waiting for a clean exit: ${e.message}`);
        throw e;
      }
      if (next && !nodeExited(next) && !next.killed) break;
      if (next) {
        killNode(next);
        ctx.nodes.delete(next.slot);
      }
      next = null;
    }
    ctx.active = next;
    next.status = "active";
    ctx.rotations++;
    ctx.lastError = null;
    saveRoute(localProxyUrl(), next.ip);
    recordReset();
    persistRouter(ctx);
    flushFrontWaiters(ctx);
    reconcileQueue(ctx);
    routerLog(`rotated ${old?.ip ?? "?"} -> ${next.ip} queue=${ctx.queue.length}/${CFG.queueSize}`);
    return { ok: true, ip: next.ip, prevIp: old?.ip ?? null, port: next.port, rotations: ctx.rotations, queue: ctx.queue.length };
  })()
    .catch((e) => {
      ctx.lastError = e.message;
      throw e;
    })
    .finally(() => {
      ctx.rotating = null;
      reconcileQueue(ctx);
    });
  return ctx.rotating;
}

function shutdownRouter(ctx) {
  if (ctx.stopping) return;
  ctx.stopping = true;
  try {
    ctx.controlServer?.close();
  } catch {}
  try {
    ctx.frontServer?.close();
  } catch {}
  for (const waiter of ctx.frontWaiters.splice(0)) {
    if (waiter.timer) clearTimeout(waiter.timer);
  }
  for (const waiter of ctx.cleanWaiters.splice(0)) {
    if (waiter.timer) clearTimeout(waiter.timer);
  }
  for (const node of [...ctx.nodes.values()]) killNode(node);
  try {
    writeJson(
      ROUTER_STATE,
      { version: 2, proxyPort: 0, controlPort: CFG.controlPort, active: null, queue: [], retiring: [], pid: 0, updatedAt: Date.now() },
      0o600,
    );
  } catch {}
  setTimeout(() => process.exit(0), 300);
}

function adoptSavedNodes(ctx) {
  const saved = readJson(ROUTER_STATE, null);
  if (!saved || saved.version !== 2) return;
  const adopt = (rec, status) => {
    if (!rec || typeof rec.slot !== "number" || !rec.port || !rec.ip) return null;
    if (!rec.pid) return null;
    try {
      process.kill(rec.pid, 0);
    } catch {
      return null;
    }
    const node = {
      id: `adopt-${rec.slot}-${rec.port}`,
      slot: rec.slot,
      port: rec.port,
      cfgPath: rec.cfgPath || null,
      pid: rec.pid,
      proc: null,
      exitedFlag: false,
      exitInfo: "",
      connections: 0,
      startedAt: Date.now(),
      ip: rec.ip,
      warp: "on",
      retiredAt: 0,
      killed: false,
      status,
    };
    ctx.nodes.set(node.slot, node);
    return node;
  };
  const active = adopt(saved.active, "active");
  if (active) ctx.active = active;
  for (const rec of Array.isArray(saved.queue) ? saved.queue : []) {
    const node = adopt(rec, "queued");
    if (node) ctx.queue.push(node);
  }
  for (const rec of Array.isArray(saved.retiring) ? saved.retiring : []) {
    if (rec?.pid) {
      try {
        process.kill(rec.pid, "SIGKILL");
      } catch {}
    }
  }
}

async function cmdRouteServe() {
  const existing = await routerStatus();
  if (existing) return 0;
  ensureDir(ROUTE_DIR);
  ensureDir(QUEUE_DIR);
  ensureDir(CFG.stateDir);
  await ensureUsque();

  const ctx = {
    active: null,
    queue: [],
    retiring: [],
    nodes: new Map(),
    pending: new Set(),
    spent: new Set(),
    cleanWaiters: [],
    frontWaiters: [],
    frontPort: 0,
    rotations: 0,
    rotating: null,
    lastError: null,
    probeCooldownUntil: 0,
    stopping: false,
    frontServer: null,
    controlServer: null,
  };
  adoptSavedNodes(ctx);
  if (!ctx.active && ctx.queue.length) ctx.active = ctx.queue.shift();
  if (ctx.active) {
    ctx.active.status = "active";
    saveRoute(localProxyUrl(), ctx.active.ip);
  }

  ctx.frontServer = startFrontProxy(ctx);
  ctx.controlServer = startControlServer(ctx);

  await new Promise((resolve, reject) => {
    ctx.controlServer.once("error", reject);
    ctx.controlServer.listen(CFG.controlPort, "127.0.0.1", () => resolve());
  }).catch(async (e) => {
    if (e.code === "EADDRINUSE") {
      const st = await routerStatus();
      if (st) process.exit(0);
    }
    routerLog(`control bind failed: ${e.message}`);
    process.exit(1);
  });

  await new Promise((resolve, reject) => {
    ctx.frontServer.once("error", (e) => {
      if (e.code === "EADDRINUSE") {
        routerLog(`proxy port ${CFG.warpPort} busy; using an ephemeral port`);
        ctx.frontServer.listen(0, "127.0.0.1", () => resolve());
      } else reject(e);
    });
    ctx.frontServer.listen(CFG.warpPort, "127.0.0.1", () => resolve());
  });
  ctx.frontPort = ctx.frontServer.address()?.port || CFG.warpPort;
  persistRouter(ctx);
  routerLog(
    `queue router ready proxy=127.0.0.1:${ctx.frontPort} control=127.0.0.1:${CFG.controlPort} targetQueue=${CFG.queueSize} probe=${CFG.queueProbe ? "on" : "off"}`,
  );
  reconcileQueue(ctx);

  const tick = setInterval(async () => {
    if (ctx.stopping || ctx.ticking) return;
    ctx.ticking = true;
    try {
      if (ctx.active && nodeExited(ctx.active)) {
        const dead = ctx.active;
        ctx.active = null;
        routerLog(`active exit ${dead.ip || "?"} went down; switching to next clean exit`);
        retireNode(ctx, dead, "exited");
        persistRouter(ctx);
        flushFrontWaiters(ctx);
        rotateActive(ctx).catch(() => {});
      }
      if (!ctx.active && !ctx.rotating) {
        const next = takeCleanNode(ctx);
        if (next) activateNode(ctx, next, { initial: true });
      }
      for (const node of [...ctx.queue]) {
        if (!nodeExited(node)) continue;
        killNode(node);
        ctx.nodes.delete(node.slot);
        const at = ctx.queue.indexOf(node);
        if (at !== -1) ctx.queue.splice(at, 1);
        routerLog(`queued exit ${node.ip || "?"} went down; dropping`);
        persistRouter(ctx);
      }
      for (const node of [...ctx.retiring]) {
        const age = Date.now() - (node.retiredAt || 0);
        if (nodeExited(node) || node.connections === 0 || age > CFG.queueDrainMs) {
          killNode(node);
          ctx.nodes.delete(node.slot);
          const at = ctx.retiring.indexOf(node);
          if (at !== -1) ctx.retiring.splice(at, 1);
          routerLog(`reaped ${node.ip || "?"} slot ${node.slot} conns=${node.connections} age=${Math.round(age / 1000)}s`);
          persistRouter(ctx);
        }
      }
      reconcileQueue(ctx);
    } catch (e) {
      routerLog(`tick error: ${e.message}`);
    } finally {
      ctx.ticking = false;
    }
  }, 2_000);
  if (tick.unref) tick.unref();

  process.on("SIGTERM", () => shutdownRouter(ctx));
  process.on("SIGINT", () => shutdownRouter(ctx));
  await new Promise(() => {});
  return 0;
}

async function cmdRouteEnsure(argv) {
  const quietFlag = argv.includes("--quiet");
  try {
    const st = await ensureRouter({ timeoutMs: Number(process.env.ZENDU_ROUTE_WAIT_MS || 120_000) });
    if (!quietFlag) {
      console.log(`route ready ip=${st.ip ?? "?"} proxy=${localProxyUrl()} control=127.0.0.1:${CFG.controlPort}`);
    }
    return 0;
  } catch (e) {
    if (!quietFlag) console.error(`route router not ready: ${e.message}`);
    return 1;
  }
}

async function cmdRouteStop() {
  try {
    await controlRequest("POST", "/shutdown", 3_000, {});
    console.log("route router stopped");
    return 0;
  } catch (e) {
    console.error(`route router not running (${e.message})`);
    return 1;
  }
}

async function cmdApi(argv) {
  // Hand the API server the actual proxy port the router bound (it may differ from the default
  // when the configured port was busy), then run it in this process so signals reach it.
  try {
    const st = await routerStatus();
    if (st) {
      process.env.ZENDU_WARP_PORT = String(st.proxyPort || routerProxyPort());
      if (st.controlPort) process.env.ZENDU_CONTROL_PORT = String(st.controlPort);
    }
  } catch {}
  const apiPath = path.join(path.dirname(SELF), "zenducode-api.mjs");
  if (!isRegularFile(apiPath)) {
    console.error(`API server module is missing: ${apiPath}`);
    return 1;
  }
  const mod = await import(pathToFileURL(apiPath).href);
  return mod.runApi(argv);
}

/* -------------------------------------------------------------------- warp */

async function warpBin() {
  return (await which("warp-cli")) || (isFile("/usr/local/bin/warp-cli") ? "/usr/local/bin/warp-cli" : null);
}

async function warpCli(bin, args, timeout = 40_000) {
  // Newer warp-cli builds refuse every subcommand until the TOS flag is passed.
  const argv = args.includes("--accept-tos") ? args : ["--accept-tos", ...args];
  const r = await runCmd(bin, argv, { timeout });
  return { code: r.code, out: (r.stdout + r.stderr).trim() };
}

function managedError(text) {
  return /managed by your organization|device is managed|mdm/i.test(text);
}

async function warpRotate(bin) {
  const port = String(CFG.warpPort);
  const settings = await warpCli(bin, ["settings"]);
  const already = /WarpProxy on port/i.test(settings.out) && settings.out.includes(port);
  if (!already) {
    await warpCli(bin, ["disconnect"]);
    await warpCli(bin, ["mode", "proxy"]);
    const setPort = await warpCli(bin, ["proxy", "port", port]);
    if (setPort.code !== 0) {
      if (managedError(setPort.out)) {
        const e = new Error("warp is managed by your organization; config is locked");
        e.reason = "managed";
        throw e;
      }
      throw new Error(`warp-cli proxy port failed: ${setPort.out}`);
    }
  }

  const rotate = await warpCli(bin, ["tunnel", "rotate-keys"]);
  if (rotate.code !== 0) {
    if (managedError(rotate.out)) {
      const e = new Error("warp is managed by your organization; key rotation refused");
      e.reason = "managed";
      throw e;
    }
    throw new Error(`warp-cli rotate-keys failed: ${rotate.out}`);
  }

  await warpCli(bin, ["disconnect"]);
  await sleep(1_500);
  const connect = await warpCli(bin, ["connect"]);
  if (connect.code !== 0) throw new Error(`warp-cli connect failed: ${connect.out}`);
}

/* ------------------------------------------------------------- auth hygiene */

function clearAuth() {
  const roots = [...new Set([CFG.dataDir, CFG.configDir, path.join(HOME, ".local/share/opencode")])];
  let removed = 0;
  for (const root of roots) {
    const file = path.join(root, "auth.json");
    if (isFile(file)) {
      try {
        fs.rmSync(file, { force: true });
        removed++;
        info(`removed ${file}`);
      } catch (e) {
        warn(`could not remove ${file}: ${e.message}`);
      }
    }
  }
  if (!removed) info("no stored auth file to remove (identity lives in the local database)");
}

/* ------------------------------------------------------------------- probe */

function engineEnv(proxy) {
  const env = { ...process.env };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete env[key];
  }
  const noProxy = new Set(
    [env.NO_PROXY ?? "", env.no_proxy ?? "", "127.0.0.1", "localhost", "::1", CFG.tunnelExtra]
      .join(",")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  env.NO_PROXY = env.no_proxy = [...noProxy].join(",");
  if (proxy) {
    env.HTTP_PROXY = env.http_proxy = proxy;
    env.HTTPS_PROXY = env.https_proxy = proxy;
  }
  return env;
}

function runProbeOnce(proxy) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill("SIGKILL");
      } catch {}
      resolve(val);
    };
    let child;
    const timer = setTimeout(() => finish(null), CFG.probeTimeoutMs);
    try {
      child = spawn(
        CFG.engine,
        ["run", "--standalone", "--model", CFG.model, PROBE_PROMPT],
        { env: engineEnv(proxy), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch {
      return finish(null);
    }
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (PROBE_OK.test(out)) return finish(true);
      if (code === 0) return finish(false);
      finish(null);
    });
  });
}

async function confirmUsage(proxy) {
  const answers = [];
  for (let i = 0; i < 3; i++) {
    answers.push(await runProbeOnce(proxy));
    if (answers.filter((a) => a === true).length >= 2) return true;
    if (answers.filter((a) => a === false).length >= 2) return false;
  }
  if (answers.includes(true)) return true;
  if (answers.includes(false)) return false;
  return null;
}

/* ----------------------------------------------------------- process control */

function ancestorsOf(pid) {
  const chain = new Set();
  if (!fs.existsSync("/proc")) return chain;
  let cur = pid;
  for (let i = 0; i < 32 && cur > 1; i++) {
    chain.add(cur);
    try {
      const stat = fs.readFileSync(`/proc/${cur}/stat`, "utf8");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      cur = Number(rest[1]);
    } catch {
      break;
    }
  }
  return chain;
}

async function killEngines() {
  if (!fs.existsSync("/proc")) {
    for (const name of ["opencode"]) await runCmd("pkill", ["-TERM", "-x", name]);
    await sleep(800);
    for (const name of ["opencode"]) await runCmd("pkill", ["-KILL", "-x", name]);
    return;
  }
  const keep = ancestorsOf(process.pid);
  keep.add(process.pid);
  const targets = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (keep.has(pid)) continue;
    let cmd = "";
    try {
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
    } catch {
      continue;
    }
    const base = (cmd.split(/\s+/)[0] || "").split("/").pop();
    if (base !== "opencode") continue;
    targets.push(pid);
  }
  for (const pid of targets) {
    info(`stopping ${pid}`);
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  await sleep(900);
  for (const pid of targets) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

/* ------------------------------------------------------------------ tunnel */

function tunnelUrl() {
  const svc = readJson(path.join(CFG.configDir, "service.json"), null);
  const route = svc?.remote?.route;
  if (!route) return null;
  return `https://${route}.${CFG.tunnelDomain}`;
}

async function tunnelProbe(url) {
  if (!url) return null;
  try {
    const body = await directGet(new URL(url).hostname, "/api/info", 8_000);
    return /"ok"|_tag|Unauthorized|Authentication|"version"/i.test(body) || body.length > 0;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ reset pipeline */

async function resetPipeline({ automatic = false, force = false, cold = false, useWarp = true, onStep = () => {} } = {}) {
  const step = (name, detail, ok = true) => {
    try {
      onStep(name, detail, ok);
    } catch {}
  };
  const waitMs = automatic ? 0 : CFG.lockWaitMs;
  const deadline = Date.now() + waitMs;
  let gotLock = acquireLock();
  step("lock", "acquiring reset lock");
  while (!gotLock && Date.now() < deadline) {
    info("another reset is running; waiting for it to finish");
    step("lock", "another reset is running · waiting");
    await sleep(1_000);
    gotLock = acquireLock();
  }
  if (!gotLock) {
    warn("another reset is already running");
    step("fail", "another reset is already running", false);
    return { ok: false, reason: "busy" };
  }

  try {
    if (automatic && CFG.maxPerHour > 0) {
      const used = resetsLastHour();
      if (used >= CFG.maxPerHour) {
        warn(`reset rate limit reached (${used}/${CFG.maxPerHour} in the last hour)`);
        step("fail", `reset rate limit reached (${used}/${CFG.maxPerHour} this hour)`, false);
        return { ok: false, reason: "limit", detail: `${used} resets this hour` };
      }
    }

    const rootless = useWarp && CFG.routeBackend !== "warp-cli";
    if (rootless) {
      try {
        await ensureRouter({ timeoutMs: CFG.lockWaitMs });
      } catch (e) {
        warn(`route router is not ready: ${e.message}`);
      }
    }
    const route = (rootless ? localProxyUrl() : readRoute()?.proxy) ?? (useWarp ? CFG.proxy : null);
    step("exit", "reading current exit address");
    const before = await exitIp(route).catch(() => null);
    info(`current exit ${before ?? "unknown"}`);
    step("exit", `current exit ${before ?? "unknown"}`);

    if (cold) {
      info("stopping engines (cold reset)");
      step("stop", "stopping engines (cold reset)");
      await killEngines();
    }

    clearAuth();

    if (!force) {
      info("checking whether the limit is still counted here");
      step("check", "checking whether the limit is counted here");
      const alive = await confirmUsage(route);
      if (alive === true) {
        clearFailure();
        info("free usage still works here, so nothing changes");
        step("skip", "quota still works here · nothing changes", true);
        return { ok: true, skipped: true, verified: true, proxy: route, ip: before, before };
      }
      if (alive === false) {
        info("the limit is counted here; rotating to a fresh exit");
        step("check", "limit is counted here · rotating exit");
      } else {
        info("could not check the limit; rotating anyway");
        step("check", "cannot read the limit · rotating anyway");
      }
    }

    let after = null;
    if (rootless) {
      step("rotate", "switching to a fresh exit route");
      try {
        const res = await controlRequest("POST", "/rotate", Math.max(600_000, CFG.queueWaitMs + 60_000));
        if (!res || res.ok === false || !res.ip) throw new Error(res?.error || "rotation returned no exit address");
        after = res.ip;
        info(`new exit ${after}`);
        step("newip", `new exit ${after}`);
      } catch (e) {
        markFailure();
        step("fail", e.message, false);
        return { ok: false, reason: "verify", detail: e.message };
      }
    } else if (useWarp) {
      const bin = await warpBin();
      if (!bin) {
        markFailure();
        step("fail", "warp-cli not installed", false);
        return { ok: false, reason: "missing", detail: "warp-cli not installed" };
      }
      let anchor = before;
      let last = "the route did not change";
      const attempts = Math.max(1, CFG.attempts);
      for (let attempt = 1; attempt <= attempts; attempt++) {
        info(`rotating WARP key (attempt ${attempt}/${CFG.attempts})`);
        step("rotate", `rotating WARP key (attempt ${attempt}/${attempts})`);
        try {
          await warpRotate(bin);
        } catch (e) {
          if (attempt >= attempts) {
            markFailure();
            step("fail", e.message, false);
            return { ok: false, reason: e.reason || "command", detail: e.message };
          }
          last = e.message;
          step("rotate", `retrying after ${e.message}`, false);
          continue;
        }
        info(`waiting for a new address through ${route}`);
        step("wait", "waiting for a new exit address");
        after = await waitIpChange(anchor, route, CFG.waitMs);
        if (!after) {
          last = "the local proxy did not come up in time";
          step("wait", "no new address yet · retrying", false);
          continue;
        }
        if (anchor && after === anchor) {
          last = "the route did not change";
          anchor = after;
          after = null;
          step("wait", "route unchanged · retrying", false);
          continue;
        }
        break;
      }
      if (!after) {
        markFailure();
        step("fail", last, false);
        return { ok: false, reason: "verify", detail: last };
      }
      info(`new exit ${after}`);
      step("newip", `new exit ${after}`);
    } else {
      step("wait", "waiting for a new exit address");
      after = await waitIpChange(before, null, CFG.waitMs);
      if (!after) {
        markFailure();
        step("fail", "the route did not change", false);
        return { ok: false, reason: "verify", detail: "the route did not change" };
      }
      step("newip", `new exit ${after}`);
    }

    let verdict = null;
    if (!cold && !rootless) {
      info(`probing quota with ${CFG.model}`);
      step("verify", `probing quota with ${CFG.model}`);
      verdict = await confirmUsage(route);
    }

    if (verdict === false) {
      warn("the pool still counts this identity on the new route");
      step("verify", "the pool still counts this identity on the new route", false);
    }
    if (verdict === null && !cold) {
      warn("quota could not be verified; keeping the changed route");
      step("verify", "quota not verified · keeping the changed route", true);
    }

    clearFailure();
    saveRoute(rootless ? localProxyUrl() : route, after);
    saveState({ lastOkAt: Date.now(), lastIp: after });
    return { ok: true, verified: verdict === true, proxy: rootless ? localProxyUrl() : route, ip: after, before };
  } finally {
    releaseLock();
  }
}

/* ------------------------------------------------------------------ watcher */

function logFiles() {
  const dirs = [...new Set([CFG.logDir, process.env.OPENCODE_LOG_DIR].filter(Boolean))];
  const files = [];
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".log")) continue;
      const file = path.join(dir, entry);
      if (isFile(file)) files.push(file);
    }
  }
  return files;
}

async function watch({ automatic = false } = {}) {
  const offsets = new Map();
  let busy = false;
  let lastAutoAt = 0;
  const settleMs = Math.max(90_000, Math.min(CFG.waitMs, 180_000));
  info(`watching ${CFG.logDir}`);

  const seed = () => {
    for (const file of logFiles()) {
      try {
        offsets.set(file, fs.statSync(file).size);
      } catch {}
    }
  };
  seed();

  for (;;) {
    await sleep(4_000);
    for (const file of logFiles()) {
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const previous = offsets.get(file);
      if (previous === undefined || stat.size < previous) {
        offsets.set(file, stat.size);
        continue;
      }
      if (stat.size === previous) continue;
      let text = "";
      try {
        const length = stat.size - previous;
        const fd = fs.openSync(file, "r");
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, previous);
        fs.closeSync(fd);
        text = buffer.toString("utf8");
      } catch {
        continue;
      }
      offsets.set(file, stat.size);
      if (!LIMIT_RE.test(text) || busy) continue;
      if (holdActive()) {
        info("limit seen but the last reset failed; holding off");
        continue;
      }
      // A rotation from the running session writes the route; that call is already continuing on it,
      // so a second rotation here would only spend another key.
      const rotatedAt = readRoute()?.at ?? 0;
      const lastTurn = Math.max(lastAutoAt, rotatedAt);
      if (automatic && Date.now() - lastTurn < settleMs) {
        const left = Math.ceil((settleMs - (Date.now() - lastTurn)) / 1000);
        info(`recent route change; letting it settle (${left}s)`);
        continue;
      }
      busy = true;
      info(`limit line detected in ${path.basename(file)}`);
      try {
        const result = await resetPipeline({ automatic });
        if (result.reason === "busy") {
          info("another reset already holds the lock; standing down");
        } else if (result.reason === "limit") {
          info(`rate limit reached; not rotating (${result.detail})`);
        } else if (!result.ok) {
          warn(`reset failed: ${result.reason}${result.detail ? ` — ${result.detail}` : ""}`);
        } else if (result.skipped) {
          info("nothing to do");
        } else {
          info(`reset ok (${result.ip})${result.verified ? " verified" : ""}`);
          lastAutoAt = Date.now();
          seed(); // drop the limit lines echoed while the route was rotating
        }
      } finally {
        busy = false;
      }
    }
  }
}

/* ----------------------------------------------------------------- commands */

async function cmdReset(argv) {
  const opts = { force: false, cold: false, useWarp: true, automatic: false, detach: false };
  let progress = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force-rotate" || a === "--no-check") opts.force = true;
    else if (a === "--cold" || a === "--kill") opts.cold = true;
    else if (a === "--hot" || a === "--no-kill") opts.cold = false;
    else if (a === "--no-warp") opts.useWarp = false;
    else if (a === "--detach" || a === "--background") opts.detach = true;
    else if (a === "--quiet") quiet = true;
    else if (a === "--progress") progress = true;
    else if (a === "--json") json = true;
    else if (a === "--automatic") opts.automatic = true;
    else if (a === "--wait") CFG.waitMs = Number(argv[++i] || CFG.waitMs);
    else if (a === "--attempts") CFG.attempts = Number(argv[++i] || CFG.attempts);
    else if (a === "--max-per-hour") CFG.maxPerHour = Number(argv[++i] || CFG.maxPerHour);
    else if (a === "--help" || a === "-h") {
      console.log("usage: zenducode reset [--force-rotate] [--detach] [--cold] [--no-warp] [--automatic]");
      console.log("                           [--progress|--json]");
      return 0;
    }
  }
  if (opts.detach) {
    const childArgs = [SELF, "reset", "--quiet", ...(opts.force ? ["--force-rotate"] : [])];
    const child = spawn(process.execPath, childArgs, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ZENDU_RESET_JOB: "1" },
      windowsHide: true,
    });
    child.unref();
    console.log(`usage reset started in the background (pid ${child.pid})`);
    console.log("exit route rotates next; this session and the OpenTunnel link stay up");
    return 0;
  }

  // Live progress: a step per line, so a dialog or shell view shows exactly where the reset is.
  // In this mode the timestamped log stays out of stdout; warnings and errors still reach stderr.
  if (progress || json) quiet = true;
  const onStep = (name, detail, ok = true) => {
    if (json) {
      console.log(JSON.stringify({ step: name, detail, ok }));
      return;
    }
    if (progress) console.log(`${ok ? "›" : "✗"} ${detail}`);
  };

  if (holdActive() && !opts.force) {
    const left = Math.round((loadState().holdUntil - Date.now()) / 1000);
    warn(`holding off for ${left}s after a failed reset`);
    onStep("hold", `holding off for ${left}s after a failed reset`, false);
    return 2;
  }
  const result = await resetPipeline({ ...opts, onStep });
  if (result.skipped) {
    onStep("done", `nothing to do · quota is alive (exit ${result.ip})`, true);
    console.log(`nothing to do — quota is alive (exit ${result.ip})`);
    return 0;
  }
  if (!result.ok) {
    onStep("fail", `reset failed: ${result.reason}${result.detail ? ` — ${result.detail}` : ""}`, false);
    console.error(`reset failed: ${result.reason}${result.detail ? ` — ${result.detail}` : ""}`);
    return 1;
  }
  onStep("done", `reset done · ${result.before ?? "?"} → ${result.ip}${result.verified ? " (verified)" : ""}`, true);
  console.log(`reset done: ${result.before ?? "?"} -> ${result.ip}${result.verified ? " (verified)" : ""}`);
  const url = tunnelUrl();
  if (url && CFG.tunnelProbe) {
    const alive = await tunnelProbe(url);
    onStep("tunnel", `tunnel ${alive ? "still up" : "NOT reachable"} · ${url}`, alive);
    console.log(`tunnel ${alive ? "still up" : "NOT reachable"}: ${url}`);
  }
  return 0;
}

async function cmdRoute(argv) {
  // A quiet rotation for a live session: fresh egress exit, no auth clear, no engine stop,
  // no usage probe. The running call failed on a spent address and continues on this one.
  if (argv.includes("--quiet")) quiet = true;
  if (CFG.routeBackend === "warp-cli") return cmdRouteWarpCli(argv);
  let gotLock = acquireLock();
  if (!gotLock) {
    warn("another reset is already running");
    return 1;
  }
  try {
    const st = await ensureRouter({ timeoutMs: Math.max(CFG.lockWaitMs, 120_000), waitReady: false });
    const before = st?.ip ?? null;
    const res = await controlRequest("POST", "/rotate", Math.max(600_000, CFG.queueWaitMs + 60_000));
    if (!res || res.ok === false || !res.ip) throw new Error(res?.error || "route rotation failed");
    clearFailure();
    saveRoute(localProxyUrl(), res.ip);
    saveState({ lastOkAt: Date.now(), lastIp: res.ip });
    if (!quiet) console.log(`route rotated ${before ?? "?"} -> ${res.ip}`);
    return 0;
  } catch (e) {
    markFailure();
    warn(e.message);
    return 1;
  } finally {
    releaseLock();
  }
}

async function cmdRouteWarpCli(argv) {
  let gotLock = acquireLock();
  if (!gotLock) {
    warn("another reset is already running");
    return 1;
  }
  try {
    const route = readRoute()?.proxy ?? CFG.proxy;
    const before = await exitIp(route).catch(() => null);
    const bin = await warpBin();
    if (!bin) {
      warn("warp-cli not installed");
      return 1;
    }
    let after = null;
    for (let attempt = 1; attempt <= Math.max(1, CFG.attempts); attempt++) {
      try {
        await warpRotate(bin);
      } catch (e) {
        if (attempt >= Math.max(1, CFG.attempts)) {
          warn(e.message);
          break;
        }
        continue;
      }
      after = await waitIpChange(before, route, CFG.waitMs);
      if (after && (!before || after !== before)) break;
    }
    if (!after || (before && after === before)) {
      markFailure();
      warn("the route did not change");
      return 1;
    }
    clearFailure();
    saveRoute(route, after);
    recordReset();
    if (!quiet) console.log(`route rotated ${before ?? "?"} -> ${after}`);
    return 0;
  } finally {
    releaseLock();
  }
}

async function cmdStatus() {
  const state = loadState();
  const rootless = CFG.routeBackend !== "warp-cli";
  const rst = rootless ? await routerStatus() : null;
  const route = rst ? { proxy: localProxyUrl(), ip: rst.ip, at: rst.updatedAt || Date.now() } : readRoute();
  const warp = rootless ? null : await warpBin();
  const warpStatus = rootless
    ? rst
      ? `rootless router ${rst.ready ? "ready" : "starting"} (${rst.rotations} rotations${rst.standby ? ", standby warm" : ""})`
      : "rootless router not running"
    : warp
      ? (await warpCli(warp, ["--accept-tos", "status"], 20_000)).out.split("\n")[0]
      : "not installed";
  const service = await runCmd(CFG.engine, ["service", "status"], { timeout: 20_000 });
  const url = tunnelUrl();
  const payload = {
    version: VERSION,
    engine: CFG.engine,
    model: CFG.model,
    web: { host: CFG.host, port: CFG.port, unit: CFG.webUnit },
    service: service.stdout.trim().split("\n")[0] || "unknown",
    route: route ? { proxy: route.proxy, ip: route.ip, at: new Date(route.at).toISOString() } : null,
    router: rst,
    api: `http://127.0.0.1:${process.env.ZENDU_API_PORT || 4000}`,
    warp: warpStatus,
    tunnel: url,
    resetsThisHour: resetsLastHour(),
    maxPerHour: CFG.maxPerHour,
    holdUntil: state.holdUntil ? new Date(state.holdUntil).toISOString() : null,
    lastOkAt: state.lastOkAt ? new Date(state.lastOkAt).toISOString() : null,
    diskFree: diskFree(),
  };
  console.log(JSON.stringify(payload, null, 2));
  return 0;
}

function diskFree() {
  try {
    const s = fs.statfsSync("/");
    return `${Math.round((s.bfree * s.bsize) / 1_048_576)}MB free`;
  } catch {
    return "unknown";
  }
}

async function cmdIp() {
  const route = (CFG.routeBackend !== "warp-cli" ? localProxyUrl() : readRoute()?.proxy) ?? CFG.proxy ?? null;
  const direct = await exitIp(null).catch(() => null);
  const routed = route ? await exitIp(route).catch(() => null) : null;
  if (route && routed) {
    try {
      saveRoute(route, routed);
    } catch {
      // state dir is root-owned on installed hosts; the reading path does not care.
    }
  }
  console.log(JSON.stringify({ direct, proxy: route, routed }, null, 2));
  return routed ? 0 : 1;
}

async function cmdProbe() {
  const route = readRoute()?.proxy ?? CFG.proxy;
  const verdict = await confirmUsage(route);
  const label = verdict === true ? "alive" : verdict === false ? "limit reached" : "unknown";
  console.log(`quota ${label} through ${route}`);
  return verdict === true ? 0 : 1;
}

async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, note) => checks.push({ name, ok, note });
  add("engine", isFile(CFG.engine), CFG.engine);
  add("config", isFile(CFG.envFile), CFG.envFile);
  const rootless = CFG.routeBackend !== "warp-cli";
  if (rootless) {
    const rst = await routerStatus();
    add(
      "router",
      Boolean(rst && rst.ready),
      rst
        ? rst.ready
          ? `${rst.ip} (${rst.rotations} rotations${rst.standby ? ", standby warm" : ""})`
          : rst.lastError || "starting"
        : "not running (run: zenducode route-ensure)",
    );
  } else {
    // Legacy hosts on the system WARP client.
    const wantsWarp = CFG.warpPort > 0;
    const warp = wantsWarp ? await warpBin() : null;
    if (wantsWarp) add("warp-cli", Boolean(warp), warp || "missing");
    if (warp) {
      const st = await warpCli(warp, ["--accept-tos", "status"], 15_000);
      add("warp", /Connected/i.test(st.out), st.out.split("\n")[0]);
    }
  }
  const ip = await exitIp(rootless ? localProxyUrl() : readRoute()?.proxy ?? null).catch(() => null);
  add("route", Boolean(ip), ip || "no exit address");
  const url = tunnelUrl();
  if (url) add("tunnel", await tunnelProbe(url), url);
  else add("tunnel", true, "not registered (pair links are on demand)");
  const units = await runCmd("systemctl", ["is-active", CFG.webUnit], { timeout: 10_000 });
  add("web unit", units.stdout.trim() === "active", units.stdout.trim() || "unknown");
  const port = await runCmd("ss", ["-lnt"], { timeout: 10_000 });
  add("port", new RegExp(`:${CFG.port}\\b`).test(port.stdout), `tcp/${CFG.port}`);
  add("disk", !/100%/.test(diskFree()), diskFree());
  const failed = checks.filter((c) => !c.ok);
  for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(9)} ${c.note}`);
  return failed.length ? 1 : 0;
}

async function cmdWarp(argv) {
  const bin = await warpBin();
  if (!bin) {
    console.error("warp-cli not installed");
    return 1;
  }
  const action = argv[0] || "status";
  if (action === "status") {
    const r = await warpCli(bin, ["--accept-tos", "status"]);
    const s = await warpCli(bin, ["settings"]);
    console.log(r.out);
    console.log(s.out);
    return r.code;
  }
  if (action === "on" || action === "connect") return (await warpCli(bin, ["connect"])).code;
  if (action === "off" || action === "disconnect") return (await warpCli(bin, ["disconnect"])).code;
  if (action === "rotate") {
    await warpRotate(bin);
    const ip = await waitIpChange(null, CFG.proxy, CFG.waitMs);
    console.log(ip ? `exit ${ip}` : "route did not change");
    return ip ? 0 : 1;
  }
  if (action === "port") {
    const port = Number(argv[1] || CFG.warpPort);
    const r = await warpCli(bin, ["proxy", "port", String(port)]);
    console.log(r.out || `proxy port ${port}`);
    return r.code;
  }
  if (action === "proxy") return (await warpCli(bin, ["mode", "proxy"])).code;
  if (action === "ensure") {
    const port = String(argv[1] || CFG.warpPort);
    await warpCli(bin, ["mode", "proxy"]);
    await warpCli(bin, ["proxy", "port", port]);
    const c = await warpCli(bin, ["connect"]);
    for (let i = 0; i < 30; i++) {
      const ok = await new Promise((resolve) => {
        const sock = net.connect({ host: "127.0.0.1", port: Number(port) });
        sock.setTimeout(2_000, () => {
          sock.destroy();
          resolve(false);
        });
        sock.on("connect", () => {
          sock.destroy();
          resolve(true);
        });
        sock.on("error", () => resolve(false));
      });
      if (ok) {
        console.log(`warp proxy 127.0.0.1:${port} ready`);
        return 0;
      }
      await sleep(2_000);
    }
    console.error(`warp proxy 127.0.0.1:${port} not listening`);
    return 1;
  }
  console.error("usage: zenducode warp <status|on|off|rotate|proxy|port N|ensure>");
  return 2;
}

async function cmdTunnel(argv) {
  const action = argv[0] || "status";
  const url = tunnelUrl();
  if (!url) {
    console.error("no OpenTunnel route registered yet — run: zenducode pair --remote");
    return 1;
  }
  if (action === "url") {
    console.log(url);
    return 0;
  }
  if (action === "probe") {
    const alive = await tunnelProbe(url);
    console.log(`${alive ? "up" : "down"} ${url}`);
    return alive ? 0 : 1;
  }
  const alive = await tunnelProbe(url);
  console.log(JSON.stringify({ url, alive, exemptFromProxy: CFG.tunnelExtra }, null, 2));
  return alive ? 0 : 1;
}

async function ensureService() {
  const status = await runCmd(CFG.engine, ["service", "status"], {
    timeout: 30_000,
    env: engineEnv(readRoute()?.proxy ?? CFG.proxy),
  });
  if (/running|active|listening|https?:\/\//i.test(status.stdout)) return true;
  info("background service is not running; starting it");
  const env = engineEnv(readRoute()?.proxy ?? CFG.proxy);
  await runCmd(CFG.engine, ["service", "start"], { timeout: 60_000, env });
  for (let i = 0; i < 10; i++) {
    await sleep(1_000);
    const again = await runCmd(CFG.engine, ["service", "status"], { timeout: 20_000, env });
    if (/running|active|listening|http:\/\//i.test(again.stdout)) return true;
  }
  return false;
}

async function cmdPair(argv) {
  await ensureService();
  const args = ["pair", ...argv];
  if (args.includes("--remote") && !args.includes("--yes") && !args.includes("-y")) args.push("--yes");
  const child = spawn(CFG.engine, args, { stdio: "inherit", env: engineEnv(readRoute()?.proxy ?? CFG.proxy) });
  return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1)));
}

async function cmdWeb(argv) {
  const action = argv[0] || "status";
  const r = await runCmd("systemctl", [action === "status" ? "is-active" : action, CFG.webUnit], { timeout: 60_000 });
  const out = (r.stdout + r.stderr).trim();
  if (out) console.log(out);
  return action === "status" ? (r.stdout.trim() === "active" ? 0 : 1) : r.code;
}

function cmdEnv(argv) {
  const rootless = CFG.routeBackend !== "warp-cli";
  const proxy = (rootless ? localProxyUrl() : readRoute()?.proxy) ?? CFG.proxy;
  const noProxy = ["127.0.0.1", "localhost", "::1", CFG.tunnelExtra].join(",");
  const lines = [
    `export HTTP_PROXY=${proxy}`,
    `export HTTPS_PROXY=${proxy}`,
    `export http_proxy=${proxy}`,
    `export https_proxy=${proxy}`,
    `export NO_PROXY=${noProxy}`,
    `export no_proxy=${noProxy}`,
    `export ZENDU_WARP_PORT=${routerProxyPort()}`,
    `export ZENDU_CONTROL_PORT=${CFG.controlPort}`,
    `export ZENDUCODE_MODEL=${CFG.model}`,
    `export OPENCODE_SERVER_PASSWORD=${CFG.password}`,
  ];
  if (argv.includes("--show-secret")) console.log(lines.join("\n"));
  else console.log(lines.filter((l) => !l.includes("PASSWORD")).join("\n"));
  return 0;
}

function cmdHistory(argv) {
  const rows = history();
  const n = Number(argv[0] || 10);
  for (const t of rows.slice(-n)) console.log(new Date(t).toISOString());
  console.log(`${resetsLastHour()} in the last hour, ${rows.length} total`);
  return 0;
}

async function cmdClean(argv) {
  const dry = !argv.includes("--yes");
  const targets = [
    `${STATE.log}.1`,
    "/var/lib/zenducode/tmp",
    "/tmp/zenducode-*",
  ];
  let freed = 0;
  for (const pattern of targets) {
    if (!pattern.includes("*")) {
      if (isFile(pattern)) {
        const size = fs.statSync(pattern).size;
        if (!dry) fs.rmSync(pattern, { force: true });
        freed += size;
        console.log(`${dry ? "would remove" : "removed"} ${pattern}`);
      }
      continue;
    }
    const dir = path.dirname(pattern);
    const base = path.basename(pattern);
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const match = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      if (!match.test(entry)) continue;
      const full = path.join(dir, entry);
      try {
        const st = fs.statSync(full);
        const size = st.isDirectory() ? 0 : st.size;
        if (!dry) fs.rmSync(full, { recursive: true, force: true });
        freed += size;
        console.log(`${dry ? "would remove" : "removed"} ${full}`);
      } catch {}
    }
  }
  const logs = logFiles().map((f) => fs.statSync(f)).reduce((a, s) => a + s.size, 0);
  console.log(`log directory holds ${(logs / 1_048_576).toFixed(1)}MB (engine owns it)`);
  console.log(`${dry ? "dry run" : "done"} — ${(freed / 1024).toFixed(0)}KB ${dry ? "would be" : ""} freed`);
  console.log(diskFree());
  return 0;
}

function cmdHelp() {
  cmdLogo();
  console.log(`ZenduCode ${VERSION}

  zenducode                       interactive engine (TUI)
  zenducode run|mini ...          engine one-shot / minimal UI (model pinned)
  zenducode api [--host H] [--port 4000] [--api-key K]
                                  OpenAI + Anthropic (Claude Code) compatible API server
  zenducode route-ensure          start the rootless exit router (no root needed)
  zenducode route-stop            stop the rootless exit router
  zenducode reset [flags]         hot reset: new exit, tunnel stays up
      --force-rotate              skip the check-first probe
      --detach                    start the reset in the background
      --cold                      also restart the engine
      --no-warp                   rotate without WARP
  zenducode status                route, warp, tunnel, caps
  zenducode ip                    direct vs routed exit address
  zenducode probe                 is the quota alive right now
  zenducode doctor                full health table
  zenducode settings [key ...]    auto-prompt, theme, model, reset policy
  zenducode jailbreak <cmd>       on|off|preset|extra|edit|show
  zenducode theme [name]          read / set the CLI theme
  zenducode install [--force]     write prompts, slash commands, and configs
  zenducode logo                  print the banner
  zenducode warp <cmd>            status|on|off|rotate|proxy|port N
  zenducode tunnel <cmd>          status|url|probe
  zenducode web <cmd>             start|stop|restart|status
  zenducode pair [--remote]       print a pairing link
  zenducode watch [--auto]        watch logs and reset on the limit line
  zenducode history [n]           recent resets
  zenducode clean [--yes]         drop stale state and logs
  zenducode env [--show-secret]   shell exports for the engine

in the TUI / web chat:
  /reset                          hot reset, session and tunnel stay up
  /zreset                         same reset, alias
  /zenducode:settings [setting]   tune the agent prompt, theme, reset policy
  /zenducode:settings jailbreak off
  /zenducode:settings preset lite
  /zenducode:settings theme orng dark`);
  return 0;
}

/* -------------------------------------------------------------------- main */

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd) return cmdHelp();

  switch (cmd) {
    case "route":
      return cmdRoute(argv.slice(1));
    case "route-serve":
      return cmdRouteServe(argv.slice(1));
    case "route-ensure":
    case "ensure-route":
      return cmdRouteEnsure(argv.slice(1));
    case "route-stop":
      return cmdRouteStop(argv.slice(1));
    case "api":
      return cmdApi(argv.slice(1));
    case "reset":
      return cmdReset(argv.slice(1));
    case "status":
      return cmdStatus();
    case "ip":
      return cmdIp();
    case "probe":
      return cmdProbe();
    case "doctor":
      return cmdDoctor();
    case "warp":
      return cmdWarp(argv.slice(1));
    case "tunnel":
      return cmdTunnel(argv.slice(1));
    case "pair":
      return cmdPair(argv.slice(1));
    case "web":
      return cmdWeb(argv.slice(1));
    case "watch":
      quiet = argv.includes("--quiet");
      return watch({ automatic: argv.includes("--auto") }).then(() => 0);
    case "history":
      return cmdHistory(argv.slice(1));
    case "clean":
      return cmdClean(argv.slice(1));
    case "env":
      return cmdEnv(argv.slice(1));
    case "settings":
      return cmdSettings(argv.slice(1));
    case "jailbreak":
    case "prompt":
      return cmdJailbreak(argv.slice(1));
    case "theme":
      return cmdTheme(argv.slice(1));
    case "install":
      return cmdInstall(argv.slice(1));
    case "logo":
    case "banner":
      return cmdLogo(argv.slice(1));
    case "version":
    case "--version":
    case "-v":
      console.log(VERSION);
      return 0;
    case "help":
    case "--help":
    case "-h":
      return cmdHelp();
    default:
      console.error(`unknown command: ${cmd}`);
      cmdHelp();
      return 2;
  }
}

main()
  .then((code) => process.exit(Number(code) || 0))
  .catch((e) => {
    fail(e?.stack || String(e));
    process.exit(1);
  });
