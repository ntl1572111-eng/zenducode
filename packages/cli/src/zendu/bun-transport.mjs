/**
 * Bun-backed HTTP transport for the upstream inference endpoint.
 *
 * The free-tier gate fingerprints the client TLS stack, so upstream calls must be made by
 * Bun's fetch. When this module runs inside a Bun-compiled ZenduCode binary it calls fetch
 * directly. Under Node it starts a small loopback Bun sidecar (discovered locally or
 * downloaded once into the state directory) that performs the fetch and streams the response
 * back. Both paths expose the same `{ status, headers, stream }` shape the API expects.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";

const IS_WIN = process.platform === "win32";
const IS_BUN = typeof globalThis.Bun === "object" && globalThis.Bun !== null;
const BUN_VERSION = String(process.env.ZENDU_BUN_VERSION || "1.5.0");

export function isBunRuntime() {
  return IS_BUN;
}

const abortError = () => {
  const e = new Error("aborted");
  e.name = "AbortError";
  e.code = "ABORT_ERR";
  return e;
};
const isAbort = (e) => e?.name === "AbortError" || e?.code === "ABORT_ERR";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRegularFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function dirWritable(dir) {
  try {
    ensureDir(dir);
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function stateDir() {
  if (process.env.ZENDU_STATE_DIR) return process.env.ZENDU_STATE_DIR;
  const sys = "/var/lib/zenducode";
  if (dirWritable(sys)) return sys;
  const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(xdg, "zenducode");
}

function runCmd(bin, args, { timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let child;
    let done = false;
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
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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

function pathBun() {
  const names = IS_WIN ? ["bun.exe", "bun"] : ["bun"];
  const dirs = [];
  if (process.platform === "linux") dirs.push("/opt/zenducode/bun");
  if (process.env.HOME) dirs.push(path.join(process.env.HOME, ".bun", "bin"));
  if (process.env.USERPROFILE) dirs.push(path.join(process.env.USERPROFILE, ".bun", "bin"));
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (dir) dirs.push(dir);
  }
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (isRegularFile(full)) return full;
    }
  }
  return null;
}

function bunAssetName() {
  const p = process.platform;
  const a = process.arch;
  if (p === "linux") {
    if (a === "x64") return "bun-linux-x64.zip";
    if (a === "arm64") return "bun-linux-aarch64.zip";
  } else if (p === "win32") {
    if (a === "x64") return "bun-windows-x64.zip";
    if (a === "arm64") return "bun-windows-arm64.zip";
  } else if (p === "darwin") {
    if (a === "x64") return "bun-darwin-x64.zip";
    if (a === "arm64") return "bun-darwin-aarch64.zip";
  }
  return null;
}

function httpsDownload(url, dest) {
  return new Promise((resolve, reject) => {
    const go = (target, redirects) => {
      const req = https.get(target, { headers: { "user-agent": "zenducode" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) return reject(new Error("download failed: too many redirects"));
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

async function extractZip(zipPath, extractDir) {
  let ok = false;
  if (!IS_WIN) {
    for (const bin of ["unzip"]) {
      const r = await runCmd(bin, ["-oq", zipPath, "-d", extractDir]);
      if (r.code === 0) {
        ok = true;
        break;
      }
    }
  }
  if (!ok) {
    const r = await runCmd("tar", ["-xf", zipPath, "-C", extractDir]);
    ok = r.code === 0;
  }
  if (!ok) {
    const r = await runCmd("python3", ["-m", "zipfile", "-e", zipPath, extractDir]);
    ok = r.code === 0;
  }
  if (!ok) {
    const r = await runCmd("python", ["-m", "zipfile", "-e", zipPath, extractDir]);
    ok = r.code === 0;
  }
  if (!ok) {
    const r = await runCmd("busybox", ["unzip", "-o", zipPath, "-d", extractDir]);
    ok = r.code === 0;
  }
  if (!ok && IS_WIN) {
    for (const bin of ["powershell", "pwsh"]) {
      const q = (s) => String(s).replace(/'/g, "''");
      const r = await runCmd(bin, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath '${q(zipPath)}' -DestinationPath '${q(extractDir)}' -Force`,
      ]);
      if (r.code === 0) {
        ok = true;
        break;
      }
    }
  }
  return ok;
}

function findBinary(dir, wanted, depth = 0, found = []) {
  if (depth > 4) return found;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findBinary(full, wanted, depth + 1, found);
    else if (entry.name === wanted) found.push(full);
  }
  return found;
}

async function downloadBun() {
  const asset = bunAssetName();
  if (!asset) throw new Error(`no Bun runtime build for ${process.platform}/${process.arch}`);
  const dest = path.join(stateDir(), "bin", IS_WIN ? "bun.exe" : "bun");
  if (isRegularFile(dest)) return dest;
  ensureDir(path.dirname(dest));
  const extractDir = path.join(stateDir(), `bun-extract-${process.pid}-${Date.now()}`);
  const zipPath = path.join(extractDir, "bun.zip");
  ensureDir(extractDir);
  try {
    const url = `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${asset}`;
    await httpsDownload(url, zipPath);
    if (!(await extractZip(zipPath, extractDir))) throw new Error("could not extract Bun archive");
    const binName = IS_WIN ? "bun.exe" : "bun";
    const found = findBinary(extractDir, binName);
    if (!found.length) throw new Error("Bun archive did not contain the runtime binary");
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.copyFileSync(found[0], tmp);
    try {
      fs.chmodSync(tmp, 0o755);
    } catch {}
    fs.renameSync(tmp, dest);
    return dest;
  } finally {
    try {
      fs.rmSync(extractDir, { recursive: true, force: true });
    } catch {}
  }
}

let bunPromise = null;

/** Resolve a usable Bun runtime: explicit env, local install, box path, PATH, or download. */
export async function ensureBunBinary() {
  const override = process.env.ZENDU_BUN_BIN;
  if (override && isRegularFile(override)) return override;
  const installed = path.join(stateDir(), "bin", IS_WIN ? "bun.exe" : "bun");
  if (isRegularFile(installed)) return installed;
  const onPath = pathBun();
  if (onPath) return onPath;
  if (!bunPromise) {
    bunPromise = downloadBun().finally(() => {
      bunPromise = null;
    });
  }
  return bunPromise;
}

/* ------------------------------------------------------------------ sidecar */

const SIDECAR_SOURCE = String.raw`
const parentPid = process.ppid;
const parentTimer = setInterval(() => {
  try { process.kill(parentPid, 0); } catch { process.exit(0); }
}, 4000);
if (parentTimer.unref) parentTimer.unref();
try {
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("close", () => process.exit(0));
} catch {}

function transportError(status, message) {
  return new Response(JSON.stringify({ error: String(message || "fetch failed") }), {
    status,
    headers: { "content-type": "application/json", "x-zendu-transport-error": "1" },
  });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return new Response("ok");
    if (request.method !== "POST" || url.pathname !== "/fetch") return new Response("not found", { status: 404 });
    let opts;
    try {
      opts = await request.json();
    } catch {
      return new Response("invalid json", { status: 400 });
    }
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs || 120000));
    const ac = new AbortController();
    const abort = (reason) => { try { ac.abort(reason); } catch {} };
    const onAbort = () => abort(new Error("client disconnected"));
    try { request.signal.addEventListener("abort", onAbort, { once: true }); } catch {}
    let timer = setTimeout(() => abort(new Error("upstream request timeout")), timeoutMs);
    const clear = () => { clearTimeout(timer); };
    let response;
    try {
      const init = {
        method: opts.method || "POST",
        headers: opts.headers || {},
        signal: ac.signal,
        // No pooled sockets: a proxy/route change must take effect on the very next fetch and
        // responses must not pin themselves to a retired exit's tunnel.
        keepalive: false,
      };
      if (opts.body !== undefined && opts.body !== null) init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
      if (opts.proxy) init.proxy = opts.proxy;
      response = await fetch(opts.targetUrl, init);
    } catch (e) {
      clear();
      if (request.signal && request.signal.aborted) return new Response("", { status: 499 });
      return transportError(502, e && e.message ? e.message : e);
    }
    clear();
    const headers = new Headers();
    for (const [key, value] of response.headers) {
      const lower = key.toLowerCase();
      if (lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding" || lower === "connection") continue;
      headers.set(key, value);
    }
    if (!response.body) return new Response(null, { status: response.status, headers });
    const reader = response.body.getReader();
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        abort(new Error("upstream response timeout"));
        try { reader.cancel().catch(() => {}); } catch {}
      }, timeoutMs);
    };
    arm();
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            clearTimeout(timer);
            try { controller.close(); } catch {}
            return;
          }
          arm();
          controller.enqueue(value);
        } catch (e) {
          clearTimeout(timer);
          try { controller.error(e); } catch {}
        }
      },
      cancel(reason) {
        clearTimeout(timer);
        abort(reason);
        try { reader.cancel(reason).catch(() => {}); } catch {}
      },
    });
    return new Response(stream, { status: response.status, headers });
  },
});
process.stdout.write(JSON.stringify({ ready: true, port: server.port, pid: process.pid }) + "\n");
`;

function sidecarScriptPath() {
  const hash = crypto.createHash("sha256").update(SIDECAR_SOURCE).digest("hex").slice(0, 12);
  const name = `bun-fetch-${hash}.mjs`;
  const bases = [];
  if (process.env.ZENDU_BUN_SCRIPT_DIR) bases.push(process.env.ZENDU_BUN_SCRIPT_DIR);
  bases.push(path.join(os.tmpdir(), "zenducode-bun"));
  bases.push(path.join(stateDir(), "tmp"));
  for (const base of bases) {
    try {
      ensureDir(base);
      const full = path.join(base, name);
      let current = null;
      try {
        current = fs.readFileSync(full, "utf8");
      } catch {}
      if (current !== SIDECAR_SOURCE) {
        const tmp = `${full}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, SIDECAR_SOURCE, { mode: 0o600 });
        try {
          fs.renameSync(tmp, full);
        } catch (e) {
          try {
            fs.rmSync(tmp, { force: true });
          } catch {}
          const raced = (() => {
            try {
              return fs.readFileSync(full, "utf8");
            } catch {
              return null;
            }
          })();
          if (raced !== SIDECAR_SOURCE) throw e;
        }
      }
      return full;
    } catch {}
  }
  throw new Error("could not write Bun transport script");
}

export class BunSidecar {
  constructor({ log = null } = {}) {
    this.log = log;
    this.child = null;
    this.port = 0;
    this.starting = null;
    this.closing = false;
    this.stderr = "";
  }

  async start() {
    if (this.port > 0 && this.child) return this.port;
    if (this.starting) return this.starting;
    this.closing = false;
    this.starting = (async () => {
      const bin = await ensureBunBinary();
      const script = sidecarScriptPath();
      const child = spawn(bin, [script], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: process.env,
      });
      this.child = child;
      this.stderr = "";
      child.stdin?.on("error", () => {});
      child.stderr?.on("data", (chunk) => {
        this.stderr = (this.stderr + chunk.toString()).slice(-4000);
      });
      const port = await new Promise((resolve, reject) => {
        let buffer = "";
        let settled = false;
        const timeoutMs = Math.max(3_000, Number(process.env.ZENDU_BUN_START_TIMEOUT_MS || 20_000));
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) {
            try {
              child.kill("SIGKILL");
            } catch {}
            if (this.child === child) this.child = null;
            reject(err);
          } else resolve(value);
        };
        const timer = setTimeout(() => {
          finish(new Error(`Bun transport sidecar did not start in ${timeoutMs}ms`));
        }, timeoutMs);
        child.stdout?.on("data", (chunk) => {
          buffer += chunk.toString();
          let nl;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (msg && msg.ready && Number(msg.port) > 0) {
                finish(null, Number(msg.port));
                return;
              }
            } catch {}
          }
        });
        child.on("error", (e) => finish(new Error(`Bun transport sidecar failed: ${e.message}`)));
        child.on("exit", (code, signal) => {
          if (!settled) {
            const detail = this.stderr.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300);
            finish(new Error(`Bun transport sidecar exited (${code ?? signal})${detail ? `: ${detail}` : ""}`));
          }
          if (this.child === child) {
            this.child = null;
            this.port = 0;
            this.starting = null;
          }
          if (!this.closing && this.log && code !== 0) {
            this.log(`Bun transport sidecar exited (${code ?? signal})`);
          }
        });
      });
      if (this.closing) {
        try {
          child.kill("SIGTERM");
        } catch {}
        throw new Error("Bun transport sidecar closed while starting");
      }
      this.port = port;
      this.starting = null;
      return port;
    })();
    try {
      return await this.starting;
    } catch (e) {
      this.starting = null;
      throw e;
    }
  }

  send({ targetUrl, method = "POST", headers = {}, body = null, proxyUrl = "", timeoutMs = 120_000, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const payload = JSON.stringify({ targetUrl, method, headers, body, proxy: proxyUrl || undefined, timeoutMs });
      let settled = false;
      let req = null;
      let stream = null;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          req?.destroy();
        } catch {}
        reject(err);
      };
      const onAbort = () => {
        const err = abortError();
        if (!settled) return fail(err);
        try {
          stream?.destroy(err);
        } catch {}
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        req = http.request(
          {
            host: "127.0.0.1",
            port: this.port,
            path: "/fetch",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload),
            },
          },
          (res) => {
            if (settled) {
              try {
                res.destroy();
              } catch {}
              return;
            }
            const responseHeaders = {};
            for (const [key, value] of Object.entries(res.headers)) {
              if (value !== undefined) responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
            }
            if (res.headers["x-zendu-transport-error"]) {
              let raw = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                if (raw.length < 8192) raw += chunk;
              });
              res.on("end", () => {
                let message = raw;
                try {
                  message = JSON.parse(raw)?.error || raw;
                } catch {}
                fail(new Error(String(message || "upstream transport failed")));
              });
              res.on("error", (e) => fail(e));
              return;
            }
            settled = true;
            stream = res;
            res.on("close", cleanup);
            resolve({ status: res.statusCode || 0, headers: responseHeaders, stream: res });
          },
        );
      } catch (e) {
        return fail(e);
      }
      req.on("error", (e) => {
        if (!settled) fail(e);
      });
      req.end(payload);
    });
  }

  async request(opts) {
    await this.start();
    try {
      return await this.send(opts);
    } catch (e) {
      if (opts?.signal?.aborted || isAbort(e)) throw abortError();
      // Only retry once when the connection failed before the sidecar saw it.
      if (e && (e.code === "ECONNREFUSED" || e.code === "ECONNRESET" || /socket hang up/i.test(e.message || ""))) {
        if (this.child && this.port > 0) throw e;
        await this.start();
        return await this.send(opts);
      }
      throw e;
    }
  }

  close() {
    this.closing = true;
    const child = this.child;
    this.child = null;
    this.port = 0;
    this.starting = null;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {}
    try {
      child.kill("SIGTERM");
    } catch {}
    const killer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 800);
    if (killer.unref) killer.unref();
  }
}

/* ---------------------------------------------------------------- direct Bun */

function directFetch({ targetUrl, method = "POST", headers = {}, body = null, proxyUrl = "", timeoutMs = 120_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const ac = new AbortController();
    let settled = false;
    let timedOut = false;
    let timer = null;
    let source = null;
    let out = null;
    const cleanup = () => {
      clearTimeout(timer);
      timer = null;
      signal?.removeEventListener("abort", onOuterAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ac.abort();
      } catch {}
      reject(err);
    };
    const onOuterAbort = () => {
      const err = abortError();
      try {
        ac.abort(err);
      } catch {}
      if (!settled) return fail(err);
      try {
        out?.destroy(err);
      } catch {}
    };
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error("upstream request timeout");
      try {
        ac.abort(err);
      } catch {}
      if (!settled) fail(err);
      else {
        try {
          out?.destroy(new Error("upstream response timeout"));
        } catch {}
      }
    }, Math.max(1000, Number(timeoutMs) || 120_000));

    // Keepalive pooling keys on the target origin, not the proxy, so a pooled socket would
    // ignore a proxyPort change and keep riding a retired route. Open one socket per fetch.
    const init = { method, headers, signal: ac.signal, keepalive: false };
    if (body !== undefined && body !== null) init.body = typeof body === "string" ? body : JSON.stringify(body);
    if (proxyUrl) init.proxy = proxyUrl;
    Promise.resolve()
      .then(() => globalThis.fetch(targetUrl, init))
      .then((res) => {
        if (settled) {
          try {
            res.body?.cancel?.();
          } catch {}
          return;
        }
        if (signal?.aborted) return fail(abortError());
        clearTimeout(timer);
        timer = null;
        const responseHeaders = {};
        for (const [key, value] of res.headers) responseHeaders[key.toLowerCase()] = value;
        const webBody = res.body;
        if (!webBody) {
          settled = true;
          cleanup();
          const empty = Readable.from([]);
          return resolve({ status: res.status, headers: responseHeaders, stream: empty });
        }
        try {
          source = Readable.fromWeb(webBody);
        } catch (e) {
          return fail(e);
        }
        out = new Transform({
          transform(chunk, _enc, cb) {
            armIdle();
            cb(null, chunk);
          },
          flush(cb) {
            clearTimeout(timer);
            timer = null;
            cb();
          },
        });
        out.on("error", () => {});
        const armIdle = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            timedOut = true;
            const err = new Error("upstream response timeout");
            try {
              out.destroy(err);
            } catch {}
            try {
              ac.abort(err);
            } catch {}
            try {
              source?.destroy(err);
            } catch {}
          }, Math.max(1000, Number(timeoutMs) || 120_000));
        };
        source.on("error", (e) => {
          if (!out.destroyed) out.destroy(signal?.aborted ? abortError() : timedOut ? new Error("upstream response timeout") : e);
        });
        out.on("close", () => {
          cleanup();
          // Only an early client-side close needs to cancel the underlying fetch; a response
          // that reached EOF has already released it.
          if (out.writableFinished) return;
          try {
            source?.destroy();
          } catch {}
          try {
            ac.abort();
          } catch {}
        });
        source.pipe(out);
        settled = true;
        armIdle();
        resolve({ status: res.status, headers: responseHeaders, stream: out });
      })
      .catch((e) => {
        if (signal?.aborted) return fail(abortError());
        if (timedOut) return fail(new Error("upstream request timeout"));
        fail(e);
      });
  });
}

/* ------------------------------------------------------------------ exports */

let sharedSidecar = null;

function getSharedSidecar() {
  if (!sharedSidecar) {
    const log = process.env.ZENDU_TRANSPORT_LOG === "1" ? (msg) => console.error(`[zenducode-bun] ${msg}`) : null;
    sharedSidecar = new BunSidecar({ log });
  }
  return sharedSidecar;
}

/**
 * Perform one upstream request via Bun's fetch. Returns `{ status, headers, stream }` where
 * stream is a Node Readable (or IncomingMessage from the sidecar) streaming response bytes.
 */
export function bunFetchRequest(opts) {
  if (IS_BUN) return directFetch(opts);
  if (opts?.client instanceof BunSidecar) return opts.client.request(opts);
  return getSharedSidecar().request(opts);
}

/** Create a short-lived Bun transport for CLI one-shot probes, releasing the child after use. */
export async function withEphemeralBunClient(fn) {
  if (IS_BUN) return await fn(null);
  const client = new BunSidecar();
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

export function shutdownTransports() {
  if (sharedSidecar) {
    try {
      sharedSidecar.close();
    } catch {}
    sharedSidecar = null;
  }
}

export const __transportTest = {
  isBunRuntime,
  stateDir,
  bunAssetName,
  sidecarScriptPath,
  BunSidecar,
  directFetch,
  sleep,
};
