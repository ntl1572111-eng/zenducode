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
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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

const ENV_FILE = process.env.ZENDUCODE_ENV || "/etc/zenducode/zenducode.env";
const fileEnv = parseEnvFile(ENV_FILE);
const pick = (key, fallback) => process.env[key] ?? fileEnv[key] ?? fallback;

const CFG = {
  envFile: ENV_FILE,
  port: Number(pick("ZENDU_PORT", 4096)),
  host: pick("ZENDU_HOST", "0.0.0.0"),
  password: pick("ZENDU_PASSWORD", ""),
  model: pick("ZENDU_MODEL", "opencode/deepseek-v4.1-flash-free"),
  proxy: pick("ZENDU_PROXY", "http://127.0.0.1:40000"),
  warpPort: Number(pick("ZENDU_WARP_PORT", 40000)),
  maxPerHour: Number(pick("ZENDU_MAX_PER_HOUR", 30)),
  attempts: Number(pick("ZENDU_ATTEMPTS", 3)),
  waitMs: Number(pick("ZENDU_WAIT_MS", 60_000)),
  cooldownMs: Number(pick("ZENDU_COOLDOWN_MS", 600_000)),
  lockWaitMs: Number(pick("ZENDU_LOCK_WAIT_MS", 120_000)),
  probeTimeoutMs: Number(pick("ZENDU_PROBE_TIMEOUT_MS", 60_000)),
  engine: pick("ZENDU_ENGINE", "/opt/opencode/opencode"),
  stateDir: pick("ZENDU_STATE_DIR", "/var/lib/zenducode"),
  logDir: pick("ZENDU_LOG_DIR", path.join(HOME, ".local/share/opencode/log")),
  dataDir: pick("ZENDU_DATA_DIR", path.join(HOME, ".local/share/opencode")),
  configDir: pick("ZENDU_CONFIG_DIR", path.join(HOME, ".config/opencode")),
  tunnelDomain: pick("ZENDU_TUNNEL_DOMAIN", "rfqd3pasyvhu.opentunnel.xyz"),
  tunnelExtra: pick("ZENDU_TUNNEL_NO_PROXY", ".opentunnel.xyz,opentunnel.xyz"),
  webUnit: pick("ZENDU_WEB_UNIT", "zenducode-web.service"),
  watchUnit: pick("ZENDU_WATCH_UNIT", "zenducode-watch.service"),
  tunnelProbe: pick("ZENDU_TUNNEL_PROBE", "1") === "1",
};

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

    const route = readRoute()?.proxy ?? (useWarp ? CFG.proxy : null);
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
    if (useWarp) {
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
    if (!cold) {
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
    saveRoute(route, after);
    saveState({ lastOkAt: Date.now(), lastIp: after });
    recordReset();
    return { ok: true, verified: verdict === true, proxy: route, ip: after, before };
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
  const route = readRoute();
  const state = loadState();
  const warp = await warpBin();
  const warpStatus = warp ? (await warpCli(warp, ["--accept-tos", "status"], 20_000)).out.split("\n")[0] : "not installed";
  const service = await runCmd(CFG.engine, ["service", "status"], { timeout: 20_000 });
  const url = tunnelUrl();
  const payload = {
    version: VERSION,
    engine: CFG.engine,
    model: CFG.model,
    web: { host: CFG.host, port: CFG.port, unit: CFG.webUnit },
    service: service.stdout.trim().split("\n")[0] || "unknown",
    route: route ? { proxy: route.proxy, ip: route.ip, at: new Date(route.at).toISOString() } : null,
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
  const route = readRoute()?.proxy ?? CFG.proxy ?? null;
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
  // Egress is direct on a host without a local proxy: no warp entry to report on.
  const wantsWarp = CFG.warpPort > 0;
  const warp = wantsWarp ? await warpBin() : null;
  if (wantsWarp) add("warp-cli", Boolean(warp), warp || "missing");
  if (warp) {
    const st = await warpCli(warp, ["--accept-tos", "status"], 15_000);
    add("warp", /Connected/i.test(st.out), st.out.split("\n")[0]);
  }
  const ip = await exitIp(readRoute()?.proxy ?? null).catch(() => null);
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
  const proxy = readRoute()?.proxy ?? CFG.proxy;
  const noProxy = ["127.0.0.1", "localhost", "::1", CFG.tunnelExtra].join(",");
  const lines = [
    `export HTTP_PROXY=${proxy}`,
    `export HTTPS_PROXY=${proxy}`,
    `export http_proxy=${proxy}`,
    `export https_proxy=${proxy}`,
    `export NO_PROXY=${noProxy}`,
    `export no_proxy=${noProxy}`,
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
