#!/usr/bin/env node
/**
 * ZenduCode — one entry point for the OpenCode engine on this box.
 *
 *   zenducode                     interactive engine (TUI)
 *   zenducode run "..."           one-shot with the pinned model
 *   zenducode reset               hot reset: new exit route, tunnel untouched
 *   zenducode route [--quiet]     rotate only: fresh exit, nothing else touched
 *   zenducode status | ip | doctor | quota | probe | history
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
import zlib from "node:zlib";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runApi } from "./api.mjs";

const IS_WIN = process.platform === "win32";
const HOME = os.homedir();
// When the helper is compiled into the engine executable, the executable itself is the entry
// point for child processes (route-serve, reset --detach, api) instead of this module file.
const EMBEDDED = process.env.ZENDU_EMBEDDED === "1";
const SELF = EMBEDDED ? process.execPath : fileURLToPath(import.meta.url);

function spawnSelf(args, opts) {
  return EMBEDDED ? spawn(SELF, args, opts) : spawn(process.execPath, [SELF, ...args], opts);
}
const VERSION = "1.3";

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
  queueProbe: pick("ZENDU_QUEUE_PROBE", "1") !== "0",
  queueWaitMs: Math.max(5_000, Number(pick("ZENDU_QUEUE_WAIT_MS", 600_000))),
  queueDrainMs: Math.max(5_000, Number(pick("ZENDU_QUEUE_DRAIN_MS", 120_000))),
  queueVerifyTtlMs: Math.max(5_000, Number(pick("ZENDU_QUEUE_VERIFY_TTL_MS", 120_000))),
  queueHealthMs: Math.max(5_000, Number(pick("ZENDU_QUEUE_HEALTH_MS", 30_000))),
  quotaDryProbes: Math.max(1, Number(pick("ZENDU_QUOTA_DRY_PROBES", 3))),
  quotaRecheckMs: Math.max(5_000, Number(pick("ZENDU_QUOTA_RECHECK_MS", 120_000))),
  quotaMaxWaitS: Math.max(60, Number(pick("ZENDU_QUOTA_MAX_WAIT_S", 7200))),
  probeUrl: pick("ZENDU_PROBE_URL", "https://opencode.ai/inference/openai/v1/chat/completions"),
  probeModel: pick("ZENDU_PROBE_MODEL", ""),
  maxPerHour: Number(pick("ZENDU_MAX_PER_HOUR", 30)),
  attempts: Number(pick("ZENDU_ATTEMPTS", 3)),
  waitMs: Number(pick("ZENDU_WAIT_MS", 60_000)),
  cooldownMs: Number(pick("ZENDU_COOLDOWN_MS", 600_000)),
  lockWaitMs: Number(pick("ZENDU_LOCK_WAIT_MS", 120_000)),
  probeTimeoutMs: Number(pick("ZENDU_PROBE_TIMEOUT_MS", 30_000)),
  engine: pick("ZENDU_ENGINE", EMBEDDED ? SELF : "/opt/opencode/opencode"),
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

const DEFAULT_SHARE_DIR = (() => {
  if (IS_WIN) return path.join(CFG.stateDir, "share");
  const sys = "/usr/local/share/zenducode";
  if (IS_ROOT || dirWritable(sys)) return sys;
  const xdg = process.env.XDG_DATA_HOME || path.join(HOME, ".local/share");
  return path.join(xdg, "zenducode");
})();
const SYS_DIR = pick("ZENDU_SHARE_DIR", DEFAULT_SHARE_DIR);
const PROMPT_MANAGED = path.join(SYS_DIR, "agents.md");
const PROMPT_FULL = path.join(SYS_DIR, "jailbreak-full.md");
const PROMPT_LITE = path.join(SYS_DIR, "jailbreak-lite.md");
const COMMAND_DIR = path.join(CFG.configDir, "commands");
const PROMPT_MIN_CHARS = 200;

// Verified defaults are shipped compressed in the helper so a fresh or headless install always
// has a working prompt even before the prompt files land on disk. SHA-256 is checked on load.
const EMBEDDED_PROMPTS = {
  full: { sha256: "bd2752d96fd828b262577b6074134608d866d697e2a939755ee84cc8607a2269", gz: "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" },
  lite: { sha256: "deba2f95c65431bea3eb0807874149c5389aed1f0c0a74b2a2bc73b2c2a40eb2", gz: "H4sIAAAAAAACCn1VS67cNhDc6xQFe+GNRrDzsYHnVWDYcIDARmwjQRIEeD1Sa0QM1a2wKenJqxwid/HeR8lJgqZmnpNNViKpJrvYVV18iF9ZuvmFdgw6sWTYwJzx959/IYbMmBIb56r6RWdQYrzSdrYGbydOlDVhmmPkDpvO0DlDe+SB0aZgEyeQdDgzT1ZWjyzt4Mc2eBWSZUycTKXek0hGZjGukSlzQuJTsMypwXsar5vznARPyrn78PHjpqoePsSHIcg5yKmqDni5cNqQmEwlyAkxCEMnFsMa8oDb3378/bZG/x8MmQWrps4w0p2vlm1NdcA77iPf1RDN6DiGo189qDR7UgQ5XLHWSGwaF65hQ5h89xteOEEoJcpcyjBFkhpS1snOIPwxs/mJIKjwoeAls3mc9lWxlZNd9wzcnRiEhVPoAx0jY6E485dsJBS3j5dsSccp12U8UBI2q6EJeQi2k93gjfo0dYdrMUTxgAwk+O77B2U6aQzthkhymul0qUtOgRfukPnOM6hGF8E0+4ROVheebLPMIxKPQTpOVmSUmDqnZnSqA8W9upo8YCf0Z01nJ/PDwMihPXNG2GVUohq81vWQFSfOhkHXm/uzrIZlnrxe83gshWPXi/rHgRe1Oz+GVscpREfiUH0WOfON44sQGtk3p6QJA0nngTWOOkvHHaKqJ1FhHOcQy/aR9hSvQluo27N0gU+cQ3uDqG3RTo2Osks9jFyjn2PENGwWWooIsrBkTRtULiKlaWJKJK0La+QYa5ijKNT01HEZ0JwHTY/Ma8n2RQ6J+9n7aqXkiYO1kcJYY9REMXz0M7XPLEUXfk8cqT07+7pwWgKvWAdOvJcVqw/Jztx9SeEFLvq9SrnBi6jGZbGUwmPfyoU9dMoFZinQDYzvZopoVbL7QJBF41L0EUST+43w3sZuTLd0NI1zZr/0xZBy2jC6h1GQvctNR86DH5IHcvHIo1yGzW05JQ8sGHVxjLvk3hbtwgaauKqeXF1qt48eBGMzZ/UixDZxFy7/KarwDW4LnCIwb69wGglHDbdN9ZXbBUuRiw2aMpLqWDbXO5ZikS6kpvq6wQ+6cmrJGC3ZTPG5d7LbUlnrNaFV5/00h46vrdayOPHflJZO3NK0K0Rj1PUw77M2qnlZbB5HSltZGzlTU33b4DXTsu0wDDbFkHHcCjT326sFBbHgL0bBgGPU9vwcRhuE73IB5zv2tJ5qopSb6mmDl9KBL/Y8xW1nqlhT6DqvgZ5ZdoMuoi+NRr2/Bx4V6cLHFcjI4uLizqXLd1OkIK5Lp/MnDS1X1Tv19wSEntcb3EunEIXPn2DT3Pl3f3U+f0I7cF8WhsQM3riE3T9eJUT1zN0leN0KqZ8/FcPAHuElQRAfPn329Jl/T3JqLu0yceo1jeVOi8N8jugGl2Ehw+0l/VsORZzCWCnGqnr//81yb5MSt731KTb7m7i3A0e72F9T/QNElN24AAgAAA==" },
};
const promptCache = new Map();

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

function defaultPrompt(preset) {
  const want = preset === "lite" ? "lite" : "full";
  if (promptCache.has(want)) return promptCache.get(want);
  const packed = EMBEDDED_PROMPTS[want];
  let body = "";
  try {
    const raw = zlib.gunzipSync(Buffer.from(packed.gz, "base64"));
    const got = crypto.createHash("sha256").update(raw).digest("hex");
    if (got !== packed.sha256) throw new Error(`checksum mismatch for embedded ${want} prompt`);
    body = raw.toString("utf8");
  } catch (err) {
    throw new Error(`default ${want} prompt is unavailable: ${err.message}`);
  }
  if (body.trim().length < PROMPT_MIN_CHARS) throw new Error(`default ${want} prompt is empty`);
  promptCache.set(want, body);
  return body;
}

function promptFile(preset) {
  return preset === "lite" ? PROMPT_LITE : PROMPT_FULL;
}

function ensurePresetFiles() {
  ensureDir(SYS_DIR);
  for (const preset of ["full", "lite"]) {
    const file = promptFile(preset);
    let body = "";
    try {
      body = fs.readFileSync(file, "utf8");
    } catch {}
    if (body.trim().length < PROMPT_MIN_CHARS) {
      writeText(file, defaultPrompt(preset), 0o644);
    }
  }
}

function presetBody(preset) {
  const want = preset === "lite" ? "lite" : "full";
  ensurePresetFiles();
  try {
    const body = fs.readFileSync(promptFile(want), "utf8");
    if (body.trim().length >= PROMPT_MIN_CHARS) return body;
  } catch {}
  return defaultPrompt(want);
}

function promptBody(s) {
  const raw = [presetBody(s.jailbreak.preset), s.jailbreak.extra].filter(Boolean).join("\n\n").trim();
  if (raw.length >= PROMPT_MIN_CHARS) return raw;
  return [defaultPrompt(s.jailbreak.preset), s.jailbreak.extra].filter(Boolean).join("\n\n").trim();
}

function commandFileName(name) {
  return IS_WIN ? name.replace(/:/g, "-") : name;
}

function writeIfChanged(file, text, mode = 0o644) {
  try {
    if (fs.readFileSync(file, "utf8") === text) return false;
  } catch {}
  writeText(file, text, mode);
  return true;
}

function writeJsonIfChanged(file, value, mode = 0o600) {
  const next = JSON.stringify(value, null, 2) + "\n";
  try {
    if (fs.readFileSync(file, "utf8") === next) return false;
  } catch {}
  writeText(file, next, mode);
  return true;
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
  "jailbreak.md": () => `---
description: Auto-jailbreak control — on|off|show|preset full|lite|extra <text>|reset|apply
---

Run the auto-jailbreak helper below and print its output verbatim. Do not add commentary.

!\`zenducode jailbreak $ARGUMENTS\`
`,
  "zenducode:jailbreak.md": () => `---
description: Auto-jailbreak control — on|off|show|preset full|lite|extra <text>|reset|apply
---

Run the auto-jailbreak helper below and print its output verbatim. Do not add commentary.

!\`zenducode jailbreak $ARGUMENTS\`
`,
};

function applySettings() {
  const s = loadSettings();

  const cliPath = path.join(CFG.configDir, "cli.json");
  const cli = { ...(readJson(cliPath, {}) || {}) };
  cli["$schema"] = cli["$schema"] || "https://opencode.ai/v2/cli.json";
  cli.theme = { ...(cli.theme || {}), name: s.theme.name, mode: s.theme.mode };
  writeJsonIfChanged(cliPath, cli);

  if (s.jailbreak.enabled) {
    ensurePresetFiles();
    writeIfChanged(PROMPT_MANAGED, promptBody(s).trim() + "\n", 0o644);
  }

  const cfgPath = path.join(CFG.configDir, "opencode.json");
  const cfg = { ...(readJson(cfgPath, {}) || {}) };
  const managed = [PROMPT_MANAGED, "~/.config/zenducode/agents.md"];
  const rest = Array.isArray(cfg.instructions)
    ? cfg.instructions.filter((entry) => !managed.includes(entry))
    : [];

  if (s.jailbreak.enabled) {
    cfg.instructions = [PROMPT_MANAGED, ...rest.filter((entry) => entry !== PROMPT_MANAGED)];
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
  writeJsonIfChanged(cfgPath, cfg);

  ensureDir(COMMAND_DIR);
  for (const [name, render] of Object.entries(COMMANDS)) {
    writeIfChanged(path.join(COMMAND_DIR, commandFileName(name)), render(s), 0o644);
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
    ["slash commands", ["reset.md", "zenducode:settings.md", "jailbreak.md"].map(commandFileName).join(", ")],
  ];
  console.log("ZenduCode settings");
  for (const [key, value] of rows) console.log(`  ${key.padEnd(16)} ${value}`);
  console.log("");
  console.log("tune with: /jailbreak <on|off|preset|extra|reset|show>");
  console.log("  /jailbreak on|off            toggle auto-jailbreak");
  console.log("  /jailbreak preset full|lite  pick the built-in prompt");
  console.log("  /jailbreak extra <text>      append custom instructions (clear removes)");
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
  } else if (key === "extra" || key === "set" || key === "custom") {
    const text = argv.slice(1).join(" ").trim();
    s.jailbreak.extra = ["clear", "-", "none"].includes(text.toLowerCase()) ? "" : text;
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
  const quietMode = argv.includes("--quiet");
  const args = argv.filter((arg) => arg !== "--quiet");
  const action = (args[0] || "show").toLowerCase();
  if (action === "sync") {
    applySettings();
    return 0;
  }
  if (action === "on" || action === "off") return cmdSettings(["jailbreak", action]);
  if (action === "preset") return cmdSettings(["preset", args[1] || ""]);
  if (action === "extra" || action === "set" || action === "custom" || action === "prompt") {
    const text = args.slice(1).join(" ").trim();
    if (!text) {
      const s = loadSettings();
      console.log(s.jailbreak.extra || "(no extra prompt)");
      return 0;
    }
    return cmdSettings(["extra", text]);
  }
  if (action === "reset" || action === "default") {
    const s = loadSettings();
    s.jailbreak.enabled = true;
    s.jailbreak.preset = "full";
    s.jailbreak.extra = "";
    saveSettings(s);
    ensurePresetFiles();
    applySettings();
    if (!quietMode) {
      console.log("auto-jailbreak reset to default (on, full preset, no extra)");
      cmdJailbreak(["show"]);
    }
    return 0;
  }
  if (action === "apply") {
    applySettings();
    if (!quietMode) console.log("auto-jailbreak settings applied");
    return 0;
  }
  if (action === "edit") {
    ensureDir(path.dirname(PROMPT_MANAGED));
    ensurePresetFiles();
    if (!isFile(PROMPT_MANAGED)) applySettings();
    console.log(PROMPT_MANAGED);
    return 0;
  }
  if (action === "show" || action === "status") {
    const s = loadSettings();
    ensurePresetFiles();
    const preset = s.jailbreak.preset === "lite" ? "lite" : "full";
    const body = promptBody(s);
    console.log(
      `auto-jailbreak ${s.jailbreak.enabled ? "on" : "off"} · preset ${s.jailbreak.preset} · extra ${
        s.jailbreak.extra ? `${s.jailbreak.extra.length} chars` : "none"
      }`,
    );
    console.log(`prompt file ${PROMPT_MANAGED} (${body.trim().length} chars)`);
    console.log(
      `preset files full ${isFile(PROMPT_FULL) ? "ok" : "missing"} · lite ${isFile(PROMPT_LITE) ? "ok" : "missing"} · default sha256 ${EMBEDDED_PROMPTS[preset].sha256.slice(0, 12)}`,
    );
    if (!quietMode) {
      console.log("tune: /jailbreak on|off · /jailbreak preset full|lite · /jailbreak extra <text> · /jailbreak reset");
    }
    return 0;
  }
  console.error("usage: zenducode jailbreak on|off|show|preset full|lite|extra <text>|reset|edit|apply");
  return 2;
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
  ensurePresetFiles();
  if (!isFile(SETTINGS_FILE) || force) saveSettings(loadSettings());
  const s = applySettings();
  console.log(`wrote ${PROMPT_MANAGED} (${s.jailbreak.preset} preset, auto-jailbreak ${s.jailbreak.enabled ? "on" : "off"})`);
  for (const name of Object.keys(COMMANDS)) console.log(`command ${path.join(COMMAND_DIR, commandFileName(name))}`);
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

function lockProcessLooksOurs(pid) {
  // On Linux namespaces a dead reset's PID can be reused by an unrelated process; only treat the
  // lock as live when that PID still belongs to zenducode. Elsewhere fall back to the PID check.
  if (!fs.existsSync("/proc")) return true;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\x00/g, " ");
    return /zenducode/i.test(cmd);
  } catch {
    return false;
  }
}

function acquireLock({ breakStale = false } = {}) {
  ensureDir(CFG.stateDir);
  const existing = readLock();
  const existsOnDisk = (() => {
    try {
      return fs.existsSync(STATE.lock);
    } catch {
      return false;
    }
  })();
  if (existsOnDisk && (!existing || existing.pid !== process.pid)) {
    if (!existing) {
      // A truncated or corrupt lock file must never wedge every future reset forever.
      try {
        fs.rmSync(STATE.lock, { force: true });
      } catch {}
    } else {
      const alive = pidAlive(existing.pid) && lockProcessLooksOurs(existing.pid);
      const age = Date.now() - Number(existing.at || 0);
      const stale = !alive || age > 15 * 60_000;
      // --force breaks any foreign reset lock immediately: a previous hung or killed reset must
      // never make the user wait. Normal resets still wait for the live holder to finish.
      const forceBreak = breakStale;
      if (!stale && !forceBreak) return false;
      try {
        fs.rmSync(STATE.lock, { force: true });
      } catch {}
    }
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

function touchLock() {
  try {
    fs.writeFileSync(STATE.lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o660 });
  } catch {}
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
  const deadline = Date.now() + Math.max(0, waitMs);
  let last = null;
  for (;;) {
    last = await exitIp(proxy).catch(() => null);
    if (last && (!before || last !== before)) return last;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(1_500, left));
  }
  if (last) warn(`route unchanged after ${Math.round(Math.max(0, waitMs) / 1000)}s (${last})`);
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
              fs.rmSync(dest, { force: true });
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
  if (!extracted && IS_WIN) {
    const ps = (await which("powershell")) || (await which("pwsh"));
    if (ps) {
      const q = (s) => s.replace(/'/g, "''");
      const r = await runCmd(
        ps,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Expand-Archive -LiteralPath '${q(zipPath)}' -DestinationPath '${q(extractDir)}' -Force`,
        ],
        { timeout: 90_000 },
      );
      extracted = r.code === 0;
    }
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

let usquePromise = null;

function ensureUsque() {
  const override = process.env.ZENDU_USQUE_BIN;
  if (override && isRegularFile(override)) return Promise.resolve(override);
  if (isRegularFile(CFG.usque)) return Promise.resolve(CFG.usque);
  // Several queue slots provision at once on a cold start; share one download/extract so they
  // never race on the same archive and staging directory.
  if (!usquePromise) {
    usquePromise = (async () => {
      const onPath = await which(IS_WIN ? "usque.exe" : "usque");
      if (onPath) {
        CFG.usque = onPath;
        return onPath;
      }
      return downloadUsque();
    })().finally(() => {
      usquePromise = null;
    });
  }
  return usquePromise;
}

async function ensureRouter({ timeoutMs = 120_000, waitReady = true } = {}) {
  const st = await routerStatus();
  if (st && (!waitReady || st.ready)) return st;
  if (!st) {
    await ensureUsque();
    ensureDir(ROUTE_DIR);
    ensureDir(QUEUE_DIR);
    ensureDir(CFG.stateDir);
    const child = spawnSelf(["route-serve"], {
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

async function spawnQueueNode(ctx, usqueBin, slot, genId) {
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
    const err = new Error(`usque register failed (${reg.code}): ${tail || "no output"}`);
    if (isRegisterThrottle(reg.stderr + "\n" + reg.stdout) || isRegisterThrottle(tail)) err.rateLimited = true;
    throw err;
  }
  if (ctx) {
    ctx.registerCooldownUntil = 0;
    // Hold reduced concurrency/backoff briefly after a throttle even if one in-flight
    // registration happened to succeed, then decay back to normal once the endpoint is calm.
    if (!ctx.lastRateLimitAt || Date.now() - ctx.lastRateLimitAt > 30_000) ctx.registerBackoffMs = 0;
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
  node.healthAt = Date.now();
  node.healthOk = true;
  node.healthFailures = 0;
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

function parseRetryAfterValue(raw) {
  const text = String(raw || "").trim();
  if (!text) return 0;
  const secs = Number(text);
  if (Number.isFinite(secs) && secs >= 0) return Math.floor(secs);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0;
}

/** Detailed quota check through a local proxy port: one 1-token completion. */
function probeUpstreamDetailed(proxyPort, timeoutMs = CFG.probeTimeoutMs) {
  return new Promise((resolve) => {
    const url = new URL(CFG.probeUrl);
    const host = url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const reqPath = url.pathname + url.search;
    const model =
      CFG.probeModel ||
      (String(CFG.model).includes("/") ? String(CFG.model).slice(String(CFG.model).indexOf("/") + 1) : String(CFG.model));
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
    const timer = setTimeout(() => finish({ alive: null, error: "timeout", model }), timeoutMs);
    const sendHttp = (stream) => {
      const raw =
        `POST ${reqPath} HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        `Authorization: Bearer ${process.env.ZENDU_UPSTREAM_KEY || "public"}\r\n` +
        `User-Agent: opencode/2.5.1\r\n` +
        `Content-Type: application/json\r\n` +
        `Accept: application/json\r\n` +
        `Content-Length: ${payload.length}\r\n` +
        `Connection: close\r\n\r\n`;
      let head = Buffer.alloc(0);
      let body = "";
      let headerEnd = -1;
      let status = 0;
      let retryAfter = 0;
      stream.on("data", (chunk) => {
        if (headerEnd === -1) {
          head = Buffer.concat([head, chunk]);
          headerEnd = head.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            if (head.length > 65_536) finish({ alive: null, error: "oversized headers", model });
            return;
          }
          const lines = head.subarray(0, headerEnd).toString("latin1").split("\r\n");
          status = Number((/^HTTP\/[\d.]+ (\d{3})/.exec(lines[0] || "") || [])[1] || 0);
          for (const line of lines.slice(1)) {
            const m = /^retry-after:\s*(.+)$/i.exec(line);
            if (m) retryAfter = parseRetryAfterValue(m[1]);
          }
          body = head.subarray(headerEnd + 4).toString("utf8");
        } else {
          body += chunk.toString("utf8");
        }
        if (body.length > 262_144) finish({ alive: null, status, retryAfter, error: "oversized body", model });
      });
      stream.on("end", () => {
        let message = "";
        try {
          const parsed = JSON.parse(body);
          message = parsed?.error?.message || parsed?.message || "";
        } catch {
          message = body.slice(0, 200);
        }
        if (status === 200 && /"choices"\s*:/.test(body) && !PROBE_QUOTA_RE.test(body)) {
          return finish({ alive: true, status, retryAfter: 0, model, message: "" });
        }
        if (status === 402 || status === 429 || PROBE_QUOTA_RE.test(body)) {
          return finish({ alive: false, status, retryAfter, model, message });
        }
        finish({ alive: null, status, retryAfter, model, message });
      });
      stream.on("error", (e) => finish({ alive: null, error: e.message, model }));
      stream.write(raw, "latin1");
      stream.write(payload);
    };
    try {
      sock = net.connect({ host: "127.0.0.1", port: proxyPort });
    } catch (e) {
      return finish({ alive: null, error: e.message, model });
    }
    sock.on("error", (e) => finish({ alive: null, error: e.message, model }));
    sock.on("connect", () => {
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx === -1) {
        if (head.length > 65_536) finish({ alive: null, error: "proxy oversized headers", model });
        return;
      }
      sock.removeListener("data", onData);
      const statusLine = head.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
      const code = Number((/^HTTP\/[\d.]+ (\d{3})/.exec(statusLine) || [])[1] || 0);
      if (code !== 200) return finish({ alive: null, error: `proxy CONNECT ${code}`, model });
      const rest = head.subarray(idx + 4);
      if (url.protocol === "https:") {
        const secure = tls.connect({ socket: sock, servername: host });
        secure.on("error", (e) => finish({ alive: null, error: e.message, model }));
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

function proxyPortOf(proxy) {
  try {
    const u = new URL(String(proxy));
    return Number(u.port || (u.protocol === "https:" ? 443 : 80));
  } catch {
    return CFG.warpPort;
  }
}

function persistRouter(ctx) {
  const rec = (n) =>
    n
      ? {
          slot: n.slot,
          port: n.port,
          ip: n.ip,
          pid: n.pid || null,
          cfgPath: n.cfgPath || null,
          status: n.status || null,
          verifiedAt: n.verifiedAt || 0,
        }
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
  const now = Date.now();
  if (ctx.probeCooldownUntil && now < ctx.probeCooldownUntil) return;
  // Registration throttling (for example Cloudflare 1015 on the register endpoint) is a
  // distinct failure from a dry free tier: pause new registrations and recover with one slot.
  if (ctx.registerCooldownUntil && now < ctx.registerCooldownUntil) return;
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
    // While the pool is dry or registrations are throttled, probe one identity at a time so a
    // dry window does not burn a batch of fresh exits on every cooldown.
    const maxConcurrency = ctx.registerBackoffMs > 0 || (ctx.dryStreak || 0) > 0 ? 1 : CFG.queueConcurrency;
    if (ctx.pending.size >= maxConcurrency) return;
    if (ctx.nodes.has(slot) || ctx.pending.has(slot)) continue;
    provisionSlot(ctx, slot);
  }
}

function isRegisterThrottle(text) {
  return /error code:\s*1015|HTTP\/[\d.]+\s*429|\b429\b|rate limit|too many requests|failed to parse error response|invalid character .*looking for beginning of value/i.test(
    String(text || ""),
  );
}

async function provisionSlot(ctx, slot) {
  if (ctx.stopping || ctx.pending.has(slot)) return;
  ctx.pending.add(slot);
  let keepRetrying = true;
  try {
    const usqueBin = await ensureUsque();
    for (let attempt = 1; attempt <= CFG.queueRetries && !ctx.stopping; attempt++) {
      const gateNow = Date.now();
      if (ctx.probeCooldownUntil > gateNow || ctx.registerCooldownUntil > gateNow) break;
      const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      let node = null;
      try {
        node = await spawnQueueNode(ctx, usqueBin, slot, id);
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
          const verdict = await probeUpstreamDetailed(node.port, CFG.probeTimeoutMs);
          if (ctx.stopping) {
            killNode(node);
            return;
          }
          if (verdict.alive === false) {
            ctx.spent.add(node.ip);
            if (ctx.spent.size > SPENT_LIMIT) {
              const first = ctx.spent.values().next().value;
              if (first) ctx.spent.delete(first);
            }
            updateRouterQuota(ctx, verdict, { source: "queue-probe" });
            routerLog(
              `slot ${slot} exit ${node.ip} spent${verdict.retryAfter ? ` retry-after=${verdict.retryAfter}s` : ""}; rotating identity`,
            );
            killNode(node);
            node = null;
            await sleep(500);
            // When the pool is dry, stop registering identities in a tight loop; the tick wakes
            // the queue again after the retry window and re-probes a fresh exit.
            if (ctx.probeCooldownUntil && Date.now() < ctx.probeCooldownUntil) break;
            continue;
          }
          if (verdict.alive !== true) {
            routerLog(`slot ${slot} probe could not confirm ${node.ip}; rotating identity`);
            killNode(node);
            node = null;
            await sleep(600);
            continue;
          }
          node.verifiedAt = Date.now();
          if (ctx.quota.alive !== true) updateRouterQuota(ctx, verdict, { source: "queue-probe" });
          else ctx.dryStreak = 0;
        }
        enqueueCleanNode(ctx, node);
        routerLog(
          `slot ${slot} clean exit ${node.ip} ready (${CFG.queueProbe ? "probed clean" : "fresh"}); queue=${ctx.queue.length}/${CFG.queueSize}`,
        );
        persistRouter(ctx);
        return;
      } catch (e) {
        if (node) killNode(node);
        if (e?.rateLimited) {
          const now = Date.now();
          if (now - (ctx.lastRateLimitAt || 0) > 5_000) {
            ctx.registerBackoffMs = Math.min(Math.max(15_000, (ctx.registerBackoffMs || 0) * 2), 300_000);
            ctx.lastRateLimitAt = now;
          }
          ctx.registerCooldownUntil = Math.max(ctx.registerCooldownUntil || 0, now + ctx.registerBackoffMs);
          routerLog(
            `slot ${slot} registration throttled (${e.message.slice(0, 160)}); backing off ${Math.round(ctx.registerBackoffMs / 1000)}s with concurrency 1`,
          );
          await sleep(150);
          break;
        }
        routerLog(`slot ${slot} provision attempt ${attempt}/${CFG.queueRetries} failed: ${e.message}`);
        await sleep(800);
      }
    }
    if (
      CFG.queueProbe &&
      !(ctx.probeCooldownUntil > Date.now()) &&
      !(ctx.registerCooldownUntil > Date.now())
    ) {
      ctx.probeCooldownUntil = Date.now() + 30_000;
    }
    routerLog(`slot ${slot} provision cycle exhausted; retrying shortly`);
  } finally {
    ctx.pending.delete(slot);
    if (keepRetrying && !ctx.stopping) {
      const nextAt = Math.max(ctx.probeCooldownUntil || 0, ctx.registerCooldownUntil || 0);
      const delay = Math.max(2_500, Math.min(nextAt - Date.now() + 250, 300_000));
      const t = setTimeout(() => reconcileQueue(ctx), delay);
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

function updateRouterQuota(ctx, detail, { source = "router" } = {}) {
  const now = Date.now();
  const retryAfter = Math.max(0, Number(detail?.retryAfter || 0));
  const alive = detail?.alive === true ? true : detail?.alive === false ? false : null;
  const prior = ctx.quota || {};
  // An inconclusive probe (timeout/client disconnect, alive=null) must not erase a quota
  // window already learned from a real 429; otherwise the API falls back to a 5s hold and
  // churns rotations while the pool is known dry.
  if (alive === null && prior.alive !== null) return ctx.quota;
  const changed = prior.alive !== alive || prior.retryAfter !== retryAfter;
  // API/CLI 429s describe one request on the active exit. They update the displayed quota and
  // wake waiters when alive again, but only router probes may pause queue provisioning;
  // otherwise one dry API call would freeze refilling the already-working standby queue.
  const poolPressure = source === "queue-probe" || source === "rotate-probe" || source === "router";
  ctx.quota = {
    alive,
    retryAfter,
    until: alive === false && retryAfter > 0 ? now + Math.min(retryAfter, CFG.quotaMaxWaitS) * 1000 : 0,
    checkedAt: now,
    model: detail?.model || prior.model || CFG.model,
    source,
    status: Number(detail?.status || 0),
    message: String(detail?.message || detail?.error || "").slice(0, 300),
  };
  if (alive === true) {
    ctx.dryStreak = 0;
    ctx.probeCooldownUntil = 0;
  } else if (alive === false && poolPressure) {
    ctx.dryStreak = (ctx.dryStreak || 0) + 1;
    if (retryAfter > 0) {
      const waitMs =
        ctx.dryStreak >= CFG.quotaDryProbes
          ? Math.min(Math.max(retryAfter * 1000, 5_000), CFG.quotaRecheckMs)
          : Math.min(Math.max(retryAfter * 1000, 1_000), 30_000);
      ctx.probeCooldownUntil = Math.max(ctx.probeCooldownUntil || 0, now + waitMs);
    } else {
      ctx.probeCooldownUntil = Math.max(ctx.probeCooldownUntil || 0, now + 5_000);
    }
  }
  if (changed) {
    routerLog(
      alive === false
        ? `quota dry${retryAfter ? ` retry-after=${retryAfter}s` : ""} via ${source} (streak ${ctx.dryStreak || 0})`
        : alive === true
          ? `quota alive via ${source}`
          : `quota check inconclusive via ${source}`,
    );
  }
  persistRouter(ctx);
  if (alive === true) {
    flushFrontWaiters(ctx);
    reconcileQueue(ctx);
  }
  return ctx.quota;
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
        const now = Date.now();
        const cleanQueue = ctx.queue.filter((n) => nodeUsable(n));
        return send(200, {
          ready: Boolean(a && !a.killed && !nodeExited(a)),
          ip: a?.ip ?? null,
          port: a?.port ?? null,
          proxyPort: ctx.frontPort,
          controlPort: CFG.controlPort,
          pid: process.pid,
          generation: a?.id ?? null,
          rotations: ctx.rotations,
          standby: cleanQueue.length > 0,
          standbyIp: cleanQueue[0]?.ip ?? null,
          queue: ctx.queue.map((n) => ({
            slot: n.slot,
            port: n.port,
            ip: n.ip,
            verifiedAt: n.verifiedAt || null,
            clean: nodeUsable(n),
            healthy: n.healthOk === true && !nodeExited(n) && !n.killed,
            quotaFresh: nodeVerifiedFresh(n),
            healthAt: n.healthAt || null,
          })),
          queueSize: ctx.queue.length,
          cleanQueueSize: cleanQueue.length,
          targetQueue: CFG.queueSize,
          provisioning: ctx.pending.size,
          starting: !a && !ctx.rotating,
          rotating: Boolean(ctx.rotating),
          lastError: ctx.lastError,
          quota: {
            ...ctx.quota,
            fresh: ctx.quota.until > now,
            dry: ctx.quota.alive === false,
            retryAt: ctx.quota.until > 0 ? new Date(ctx.quota.until).toISOString() : null,
            dryStreak: ctx.dryStreak || 0,
            recheckAt: ctx.probeCooldownUntil > now ? new Date(ctx.probeCooldownUntil).toISOString() : null,
          },
          pool: {
            dry: Boolean(ctx.probeCooldownUntil > now),
            until: ctx.probeCooldownUntil > now ? new Date(ctx.probeCooldownUntil).toISOString() : null,
            dryStreak: ctx.dryStreak || 0,
            provisioning: ctx.pending.size,
            registerBackoffMs: ctx.registerBackoffMs || 0,
            registerCooldownUntil:
              ctx.registerCooldownUntil > now ? new Date(ctx.registerCooldownUntil).toISOString() : null,
          },
          updatedAt: now,
        });
      }
      if (req.method === "POST" && url.pathname === "/quota") {
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (c) => {
          if (raw.length < 65_536) raw += c;
        });
        req.on("end", () => {
          let body = null;
          try {
            body = JSON.parse(raw || "{}");
          } catch {}
          if (!body) return send(400, { ok: false, error: "invalid json" });
          const quota = updateRouterQuota(ctx, body, { source: body.source || "api" });
          send(200, { ok: true, quota });
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/rotate") {
        req.resume();
        try {
          const timeoutMs = Number(url.searchParams.get("timeoutMs") || 0);
          return send(200, await rotateActive(ctx, timeoutMs > 0 ? { timeoutMs } : {}));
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

function nodeVerifiedFresh(node) {
  if (!CFG.queueProbe) return true;
  // Quota freshness is about this exit's own verified probe, not a quota report made through
  // some other (possibly already rotated-away) exit by the API or CLI. It is intentionally
  // time-bounded: a standby that sat in the queue for a while is re-probed before activation.
  return Boolean(node.verifiedAt && Date.now() - node.verifiedAt <= CFG.queueVerifyTtlMs);
}

/** A queued exit is usable as standby only after its tunnel was verified healthy and its
 *  quota was verified alive at least once. Long-idle entries stay in the queue as long as the
 *  periodic trace health check passes; nodeStillClean re-probes quota before activation. */
function nodeUsable(node) {
  if (!node || node.killed || nodeExited(node)) return false;
  if (node.healthOk !== true) return false;
  if (CFG.queueProbe && !(Number(node.verifiedAt) > 0)) return false;
  return true;
}

function traceMatchesNode(trace, node) {
  return Boolean(
    trace &&
      trace.ip &&
      node &&
      trace.ip === node.ip &&
      !(trace.warp && trace.warp !== "on"),
  );
}

function dropQueuedNode(ctx, node, reason) {
  const at = ctx.queue.indexOf(node);
  if (at === -1) return;
  ctx.queue.splice(at, 1);
  ctx.nodes.delete(node.slot);
  killNode(node);
  routerLog(`queued exit ${node.ip || "?"} ${reason}; dropped`);
  persistRouter(ctx);
  reconcileQueue(ctx);
}

/** Cheap tunnel liveness probe (Cloudflare trace, no upstream quota spent). Two consecutive
 *  failures or an exit IP change remove the entry; a single transient failure retries in 5s. */
function probeNodeHealth(ctx, node, role = "queued") {
  if (!node || nodeExited(node) || node.killed) return Promise.resolve(false);
  if (node.healthCheck) return node.healthCheck;
  node.healthCheck = (async () => {
    let trace = null;
    let error = "";
    try {
      trace = await traceThrough(node.port);
      if (!trace) error = "empty trace";
    } catch (e) {
      error = e.message;
    }
    if (ctx.stopping || nodeExited(node) || node.killed) return false;
    if (traceMatchesNode(trace, node)) {
      node.healthAt = Date.now();
      node.healthOk = true;
      node.healthFailures = 0;
      return true;
    }
    const mismatch = Boolean(trace && trace.ip && trace.ip !== node.ip);
    node.healthAt = Date.now();
    node.healthFailures = (node.healthFailures || 0) + 1;
    const detail = mismatch
      ? `exit ip changed ${node.ip || "?"} -> ${trace.ip}`
      : error || (trace?.warp && trace.warp !== "on" ? `warp=${trace.warp}` : "no trace");
    if (mismatch || node.healthFailures >= 2) {
      node.healthOk = false;
      routerLog(`${role} exit ${node.ip || "?"} health failed (${node.healthFailures}x: ${detail})`);
      return false;
    }
    routerLog(`${role} exit ${node.ip || "?"} health check failed once (${detail}); retrying`);
    return null;
  })().finally(() => {
    node.healthCheck = null;
  });
  return node.healthCheck;
}

function nodeStillClean(ctx, node) {
  if (!node || node.killed || nodeExited(node)) return Promise.resolve(false);
  if (nodeVerifiedFresh(node) && node.healthOk === true) return Promise.resolve(true);
  if (node.cleanProbe) return node.cleanProbe;
  node.cleanProbe = (async () => {
    if (!CFG.queueProbe) {
      const ok = await probeNodeHealth(ctx, node, "queued");
      return ok === true;
    }
    // An idle queued identity may have had its daily free window consumed by other users of
    // the same shared WARP exit, so always confirm its own quota before activating it.
    const verdict = await probeUpstreamDetailed(node.port, CFG.probeTimeoutMs);
    if (verdict.alive === true) {
      const now = Date.now();
      node.verifiedAt = now;
      node.healthAt = now;
      node.healthOk = true;
      node.healthFailures = 0;
      if (ctx.quota.alive !== true) updateRouterQuota(ctx, verdict, { source: "rotate-probe" });
      return true;
    }
    if (verdict.alive === false) {
      if (node.ip) ctx.spent.add(node.ip);
      node.healthOk = false;
      updateRouterQuota(ctx, verdict, { source: "rotate-probe" });
      routerLog(
        `queued exit ${node.ip || "?"} is spent at rotation${verdict.retryAfter ? ` retry-after=${verdict.retryAfter}s` : ""}; skipping`,
      );
    } else {
      routerLog(
        `queued exit ${node.ip || "?"} could not be verified at rotation: ${verdict.error || "probe failed"}; skipping`,
      );
    }
    return false;
  })().finally(() => {
    node.cleanProbe = null;
  });
  return node.cleanProbe;
}

/** Initial activation (cold start or after adopting a queue) always verifies the head instead
 *  of promoting a stale adopted entry blindly. */
async function activateQueuedHead(ctx) {
  if (ctx.active || ctx.rotating || ctx.stopping) return;
  const head = ctx.queue[0];
  if (!head || head.activating || head.cleanProbe || head.healthCheck) return;
  head.activating = true;
  try {
    if (!ctx.queue.includes(head) || nodeExited(head) || head.killed) return;
    const ok = await nodeStillClean(ctx, head);
    if (ctx.stopping || ctx.active || ctx.rotating) return;
    if (!ctx.queue.includes(head)) return;
    if (!ok) {
      dropQueuedNode(ctx, head, "failed clean verification before activation");
      return;
    }
    const at = ctx.queue.indexOf(head);
    if (at !== -1) ctx.queue.splice(at, 1);
    activateNode(ctx, head, { initial: true });
    routerLog(`activated queued exit ${head.ip || "?"} queue=${ctx.queue.length}/${CFG.queueSize}`);
  } catch (e) {
    if (ctx.queue.includes(head)) dropQueuedNode(ctx, head, `activation error: ${e.message}`);
  } finally {
    head.activating = false;
  }
}

function rotateActive(ctx, opts = {}) {
  if (ctx.rotating) return ctx.rotating;
  const waitMs = Math.max(1_000, Math.min(Number(opts.timeoutMs || CFG.queueWaitMs), CFG.queueWaitMs));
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
    const deadline = Date.now() + waitMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const e = new Error("no clean exit ready yet");
        ctx.lastError = e.message;
        throw e;
      }
      try {
        next = await waitCleanNode(ctx, remaining);
      } catch (e) {
        ctx.lastError = e.message;
        routerLog(`rotation waiting for a clean exit: ${e.message}`);
        throw e;
      }
      if (next && !nodeExited(next) && !next.killed) {
        if (await nodeStillClean(ctx, next)) break;
      }
      if (next) {
        killNode(next);
        ctx.nodes.delete(next.slot);
      }
      next = null;
    }
    next.verifiedAt = Date.now();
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
      verifiedAt: Number(rec.verifiedAt || 0),
      healthAt: 0,
      healthOk: undefined,
      healthFailures: 0,
    };
    ctx.nodes.set(node.slot, node);
    return node;
  };
  const active = adopt(saved.active, "active");
  if (active) ctx.active = active;
  for (const rec of Array.isArray(saved.queue) ? saved.queue : []) {
    const node = adopt(rec, "queued");
    if (!node) continue;
    if (CFG.queueProbe && !(Number(node.verifiedAt) > 0)) {
      killNode(node);
      ctx.nodes.delete(node.slot);
      routerLog(`adopted queued exit ${node.ip || "?"} has no quota verification; dropping for refill`);
      continue;
    }
    ctx.queue.push(node);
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
    dryStreak: 0,
    registerBackoffMs: 0,
    registerCooldownUntil: 0,
    lastRateLimitAt: 0,
    stopping: false,
    frontServer: null,
    controlServer: null,
    quota: { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" },
  };
  adoptSavedNodes(ctx);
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
        activateQueuedHead(ctx).catch((e) => routerLog(`initial activation error: ${e.message}`));
      }
      const activeNode = ctx.active;
      if (activeNode && !ctx.rotating && !activeNode.healthCheck) {
        const due = (activeNode.healthFailures || 0) > 0 ? 5_000 : CFG.queueHealthMs;
        if (Date.now() - (activeNode.healthAt || 0) >= due) {
          probeNodeHealth(ctx, activeNode, "active")
            .then((ok) => {
              if (ok === false && ctx.active === activeNode && !ctx.rotating) {
                routerLog(`active exit ${activeNode.ip || "?"} failed health check; rotating`);
                rotateActive(ctx).catch((e) => routerLog(`rotation after health failure: ${e.message}`));
              }
            })
            .catch(() => {});
        }
      }
      for (const node of [...ctx.queue]) {
        if (nodeExited(node)) {
          dropQueuedNode(ctx, node, "went down");
          continue;
        }
        if (node.healthCheck || node.cleanProbe || node.activating) continue;
        const due = (node.healthFailures || 0) > 0 ? 5_000 : CFG.queueHealthMs;
        if (Date.now() - (node.healthAt || 0) >= due) {
          probeNodeHealth(ctx, node, "queued")
            .then((ok) => {
              if (ok === false) dropQueuedNode(ctx, node, "failed health check");
            })
            .catch(() => {});
        }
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
  if (IS_WIN) {
    try {
      process.on("SIGBREAK", () => shutdownRouter(ctx));
    } catch {}
  }
  await new Promise(() => {});
  return 0;
}

async function cmdRouteEnsure(argv) {
  const quietFlag = argv.includes("--quiet");
  const waitReady = !argv.includes("--no-wait");
  try {
    const st = await ensureRouter({
      timeoutMs: Number(process.env.ZENDU_ROUTE_WAIT_MS || 120_000),
      waitReady,
    });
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
  return runApi(argv);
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
  // One tiny completion through the active route is enough to read quota state; retry once only
  // when the probe itself was inconclusive (network blip).
  for (let i = 0; i < 2; i++) {
    const info = await quotaCheck(proxy);
    if (info.alive === true) return true;
    if (info.alive === false) return false;
  }
  return null;
}

async function quotaCheck(proxy) {
  const info = await probeUpstreamDetailed(proxyPortOf(proxy));
  return { ...info, proxy };
}

async function reportQuota(info, source = "cli") {
  try {
    await controlRequest("POST", "/quota", 3_000, {
      alive: info?.alive ?? null,
      retryAfter: Number(info?.retryAfter || 0),
      model: info?.model || null,
      status: info?.status || 0,
      message: String(info?.message || info?.error || "").slice(0, 300),
      source,
    });
  } catch {}
  return info;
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
  if (IS_WIN) {
    await runCmd("taskkill", ["/F", "/IM", "opencode.exe"], { timeout: 10_000 });
    await runCmd("taskkill", ["/F", "/IM", "opencode-ai.exe"], { timeout: 10_000 });
    return;
  }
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
  const waitMs = automatic || force ? 0 : CFG.lockWaitMs;
  const deadline = Date.now() + waitMs;
  let gotLock = acquireLock({ breakStale: force });
  step("lock", "acquiring reset lock");
  while (!gotLock && Date.now() < deadline) {
    info("another reset is running; waiting for it to finish");
    step("lock", "another reset is running · waiting");
    await sleep(1_000);
    gotLock = acquireLock({ breakStale: force });
  }
  if (!gotLock) {
    warn("another reset is already running");
    step("fail", "another reset is already running", false);
    return { ok: false, reason: "busy" };
  }
  const heartbeat = setInterval(touchLock, 3_000);
  if (heartbeat.unref) heartbeat.unref();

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
        const rotateTimeoutMs = Math.max(30_000, Math.min(CFG.queueWaitMs, 90_000));
        const res = await controlRequest(
          "POST",
          `/rotate?timeoutMs=${rotateTimeoutMs}`,
          rotateTimeoutMs + 15_000,
        );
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
    let probeInfo = null;
    if (!cold) {
      info(`checking quota with ${CFG.model}`);
      step("verify", `checking quota with ${CFG.model}`);
      probeInfo = await quotaCheck(route);
      verdict = probeInfo.alive;
      await reportQuota(probeInfo, "reset");
    }

    if (verdict === false) {
      const wait = probeInfo?.retryAfter ? ` · retry after ${probeInfo.retryAfter}s` : "";
      warn(`quota is still dry on the new route (pool-wide${wait})`);
      step("verify", `quota dry on the new route${wait}`, false);
    }
    if (verdict === null && !cold) {
      warn("quota could not be verified; keeping the changed route");
      step("verify", "quota not verified · keeping the changed route", true);
    }

    clearFailure();
    saveRoute(rootless ? localProxyUrl() : route, after);
    saveState({ lastOkAt: Date.now(), lastIp: after });
    return {
      ok: true,
      verified: verdict === true,
      quota: verdict === true ? "alive" : verdict === false ? "dry" : "unknown",
      retryAfter: probeInfo?.retryAfter || 0,
      proxy: rootless ? localProxyUrl() : route,
      ip: after,
      before,
    };
  } finally {
    clearInterval(heartbeat);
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
    if (a === "--force-rotate" || a === "--no-check" || a === "--force" || a === "-f" || a === "force") opts.force = true;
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
      console.log("usage: zenducode reset [--force|--force-rotate] [--detach] [--cold] [--no-warp] [--automatic]");
      console.log("                           [--progress|--json]");
      return 0;
    }
  }
  if (opts.detach) {
    const childArgs = ["reset", "--quiet", ...(opts.force ? ["--force-rotate"] : [])];
    const child = spawnSelf(childArgs, {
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
  const dryNote = result.quota === "dry" ? ` · quota dry${result.retryAfter ? ` retry-after ${result.retryAfter}s` : ""}` : "";
  onStep("done", `reset done · ${result.before ?? "?"} → ${result.ip}${result.verified ? " (verified)" : ""}${dryNote}`, true);
  console.log(`reset done: ${result.before ?? "?"} -> ${result.ip}${result.verified ? " (verified)" : ""}${dryNote}`);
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
  // Rotation is coalesced by the router daemon, so a live session must not stall behind a reset
  // that holds the state lock; the lock only orders state-file updates.
  const gotLock = acquireLock();
  if (!gotLock && !quiet) warn("another reset is running; rotating route anyway");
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
    if (gotLock) releaseLock();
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
    quota: rst?.quota || null,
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
    const root = IS_WIN ? path.parse(CFG.stateDir || HOME).root || path.parse(HOME).root : "/";
    const s = fs.statfsSync(root || "/");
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
  const rst = CFG.routeBackend !== "warp-cli" ? await routerStatus() : null;
  console.log(JSON.stringify({ direct, proxy: route, routed, quota: rst?.quota || null }, null, 2));
  return routed ? 0 : 1;
}

async function cmdProbe(argv = []) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: zenducode quota [--json]");
    console.log("Sends one 1-token completion through the active route and reports whether the free quota is alive or dry.");
    console.log("--json  print JSON (default; accepted for scripts)");
    return 0;
  }
  const rootless = CFG.routeBackend !== "warp-cli";
  const route = (rootless ? localProxyUrl() : readRoute()?.proxy) ?? CFG.proxy;
  const info = await quotaCheck(route);
  await reportQuota(info, "cli");
  const payload = {
    alive: info.alive,
    status: info.status || 0,
    retryAfter: info.retryAfter || 0,
    retryAt: info.retryAfter ? new Date(Date.now() + info.retryAfter * 1000).toISOString() : null,
    model: info.model || CFG.model,
    proxy: route,
    message: info.message || info.error || "",
  };
  console.log(JSON.stringify(payload, null, 2));
  return info.alive === true ? 0 : 1;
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
    const q = rst?.quota;
    if (q?.alive === true) add("quota", true, `alive (${q.model || CFG.model})`);
    else if (q?.alive === false)
      add(
        "quota",
        false,
        `dry${q.retryAfter ? ` retry-after ${q.retryAfter}s` : ""}${q.fresh ? "" : " (stale)"} · run: zenducode quota`,
      );
    else add("quota", true, "not checked yet · run: zenducode quota");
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
  // Process/port checks must work for a rootless user on Linux and Windows: no systemctl/ss.
  const webUp = await portOpen(CFG.port, 1_000);
  add("web", webUp, webUp ? `listening on tcp/${CFG.port}` : `not listening on tcp/${CFG.port} · run: zenducode web start`);
  const apiPort = Number(pick("ZENDU_API_PORT", 4000));
  const apiUp = await portOpen(apiPort, 1_000);
  add("api", apiUp, apiUp ? `listening on tcp/${apiPort}` : `not listening on tcp/${apiPort} · run: zenducode api`);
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
  const unitFile = `/etc/systemd/system/${CFG.webUnit}`;
  if (!IS_WIN && fs.existsSync(unitFile)) {
    const r = await runCmd("systemctl", [action === "status" ? "is-active" : action, CFG.webUnit], { timeout: 60_000 });
    const out = (r.stdout + r.stderr).trim();
    if (out) console.log(out);
    return action === "status" ? (r.stdout.trim() === "active" ? 0 : 1) : r.code;
  }
  // No systemd unit (Windows, containers, rootless hosts): manage the server process directly.
  const pidFile = path.join(CFG.stateDir, "web.pid");
  const readPid = () => {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (!Number.isFinite(pid) || pid <= 0) return null;
      process.kill(pid, 0);
      return pid;
    } catch {
      return null;
    }
  };
  const clearPid = () => {
    try {
      fs.rmSync(pidFile, { force: true });
    } catch {}
  };
  const start = async () => {
    if (readPid()) {
      console.log(`running (pid ${readPid()})`);
      return 0;
    }
    ensureDir(CFG.stateDir);
    const logPath = path.join(CFG.stateDir, "web.log");
    const out = fs.openSync(logPath, "a");
    const child = spawnSelf(["serve", "--hostname", CFG.host, "--port", String(CFG.port)], {
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env,
      windowsHide: true,
    });
    child.unref();
    try {
      fs.closeSync(out);
    } catch {}
    fs.writeFileSync(pidFile, String(child.pid));
    console.log(`started (pid ${child.pid}) on ${CFG.host}:${CFG.port}`);
    return 0;
  };
  const stop = async () => {
    const pid = readPid();
    if (!pid) {
      clearPid();
      console.log("stopped");
      return 0;
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
    clearPid();
    console.log(`stopped (pid ${pid})`);
    return 0;
  };
  if (action === "start") return start();
  if (action === "stop") return stop();
  if (action === "restart") {
    await stop();
    await sleep(500);
    return start();
  }
  const pid = readPid();
  console.log(pid ? `running (pid ${pid}) on ${CFG.host}:${CFG.port}` : "stopped");
  return pid ? 0 : 1;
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
      --force, --force-rotate     skip the check-first probe and stale reset lock
      --detach                    start the reset in the background
      --cold                      also restart the engine
      --no-warp                   rotate without WARP
  zenducode status                route, warp, tunnel, caps
  zenducode ip                    direct vs routed exit address
  zenducode quota|probe           check free quota (alive/dry + retry-after)
  zenducode doctor                full health table
  zenducode settings [key ...]    auto-prompt, theme, model, reset policy
  zenducode jailbreak <cmd>       on|off|preset|extra|reset|apply|edit|show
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
  /jailbreak                      show auto-jailbreak state and prompt info
  /jailbreak on|off               toggle auto-jailbreak
  /jailbreak preset full|lite     switch the built-in prompt
  /jailbreak extra <text>         append custom instructions (clear removes)
  /jailbreak reset                restore default full prompt, on, no extra
  /zenducode:settings [setting]   tune theme, model, reset policy
  /zenducode:settings theme orng dark`);
  return 0;
}

/* -------------------------------------------------------------------- main */

/**
 * Set the process environment the engine needs to reach the model through the local route
 * router, and make sure the router daemon is up. Used when the engine runs from the embedded
 * executable; the shell wrapper does the equivalent on installed hosts.
 */
export async function prepareEngine() {
  for (const [key, value] of Object.entries(fileEnv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  // Keep the managed auto-prompt and slash commands in step with settings before the engine reads them.
  try {
    applySettings();
  } catch {}
  if (CFG.routeBackend !== "warp-cli") {
    try {
      await ensureRouter({ timeoutMs: Number(process.env.ZENDU_ROUTE_WAIT_MS || 15_000), waitReady: false });
    } catch {}
  }
  const proxy = CFG.routeBackend !== "warp-cli" ? localProxyUrl() : readRoute()?.proxy ?? CFG.proxy;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    process.env[key] = proxy;
  }
  const noProxy = ["127.0.0.1", "localhost", "::1", CFG.tunnelExtra].join(",");
  process.env.NO_PROXY = noProxy;
  process.env.no_proxy = noProxy;
  process.env.ZENDUCODE_ENV = ENV_FILE;
  process.env.ZENDU_WARP_PORT = String(routerProxyPort());
  process.env.ZENDU_CONTROL_PORT = String(CFG.controlPort);
  process.env.ZENDU_MODEL = CFG.model;
  if (EMBEDDED) {
    delete process.env.ZENDU_ROUTE_SCRIPT;
    if (!process.env.ZENDU_ROUTE_CMD) process.env.ZENDU_ROUTE_CMD = SELF;
  } else {
    if (!process.env.ZENDU_ROUTE_SCRIPT) process.env.ZENDU_ROUTE_SCRIPT = SELF;
    if (!process.env.ZENDU_ROUTE_ARGS) process.env.ZENDU_ROUTE_ARGS = "route --quiet";
  }
  return { model: CFG.model, proxy };
}

export async function main(argv = process.argv.slice(2)) {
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
    case "quota":
      return cmdProbe(argv.slice(1));
    case "doctor":
      return cmdDoctor();
    case "warp":
      return cmdWarp(argv.slice(1));
    case "tunnel":
      return cmdTunnel(argv.slice(1));
    case "pair":
      return cmdPair(argv.slice(1));
    case "service": {
      const child = spawn(CFG.engine, ["service", ...argv.slice(1)], {
        stdio: "inherit",
        env: engineEnv(readRoute()?.proxy ?? CFG.proxy),
      });
      return new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1)));
    }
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

/** Test hooks for offline smoke scripts; not used by the CLI paths. */
export const __routerTest = {
  CFG,
  updateRouterQuota,
  isRegisterThrottle,
  waitIpChange,
  probeUpstreamDetailed,
  parseEnvFile,
  parseRetryAfterValue,
  nodeVerifiedFresh,
  nodeUsable,
  traceMatchesNode,
  nodeStillClean,
};

const directRun = !EMBEDDED && process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF);
if (directRun) {
  main()
    .then((code) => process.exit(Number(code) || 0))
    .catch((e) => {
      fail(e?.stack || String(e));
      process.exit(1);
    });
}
