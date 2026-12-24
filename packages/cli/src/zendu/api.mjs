/**
 * ZenduCode API server — OpenAI and Anthropic (Claude Code) compatible endpoints.
 *
 * Every upstream request rides the same local rootless route router the engine uses
 * (127.0.0.1:ZENDU_WARP_PORT). When the upstream answers a spent egress address with a
 * quota/limit error, the request is held open, the router swaps to its pre-warmed clean
 * route, and the same request is sent again. The client never sees the rotation.
 */

import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const EMBEDDED = process.env.ZENDU_EMBEDDED === "1";
const SELF_DIR = fileURLToPath(new URL(".", import.meta.url));
const HELPER = fileURLToPath(new URL("./helper.mjs", import.meta.url));
const HELPER_SCRIPT = fileURLToPath(new URL("./zenducode.mjs", import.meta.url));

// Run the route helper either through the embedded executable itself or through Node on the
// standalone module, depending on how this code was started.
function spawnHelper(args, opts) {
  const script = fs.existsSync(HELPER) ? HELPER : HELPER_SCRIPT;
  return EMBEDDED ? spawn(process.execPath, args, opts) : spawn(process.execPath, [script, ...args], opts);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepAbortable = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
const abortError = () => {
  const e = new Error("aborted");
  e.name = "AbortError";
  e.code = "ABORT_ERR";
  return e;
};
const isAbort = (e) => e?.name === "AbortError" || e?.code === "ABORT_ERR";
/** Wait for a promise, but resolve/reject promptly when the signal aborts. */
const raceAbort = (promise, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      Promise.resolve(promise).catch(() => {});
      reject(abortError());
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      Promise.resolve(promise).catch(() => {});
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
const randomID = (prefix) => `${prefix}${crypto.randomBytes(12).toString("hex")}`;

const QUOTA_RE =
  /FreeUsageLimit|FreeLimit|free usage|usage limit|quota (exceeded|reached|exhausted)|out of credits|insufficient (quota|credits|balance)/i;
// Any 402/429 is a quota/limit reply. Other statuses only count when the body carries an
// explicit quota marker; bare "limit reached" is too broad (context-length errors match it).
const isQuota = (status, text) => status === 402 || status === 429 || (status >= 400 && QUOTA_RE.test(text || ""));

function parseRetryAfter(value) {
  if (value === undefined || value === null || value === "") return 0;
  const raw = String(value).trim();
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, Math.ceil((when - Date.now()) / 1000));
  return 0;
}

const DEFAULT_FREE_MODELS = [
  // Wire ids from https://opencode.ai/inference/openai/v1/models
  "deepseek-v4.1-flash-free", // DeepSeek V4.1 Flash 1214 Free (canonical deepseek/deepseek-v4.1-flash-1214)
  "big-pickle",
  "mimo-v2.6-flash-free",
];

/* ------------------------------------------------------------ proxy transport */

function connectThroughProxy(proxyHost, proxyPort, host, port, timeoutMs, opts = {}) {
  return new Promise((resolve, reject) => {
    const signal = opts.signal;
    let done = false;
    let sock = null;
    let tlsSock = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const destroyAll = () => {
      try {
        tlsSock?.destroy();
      } catch {}
      try {
        sock?.destroy();
      } catch {}
    };
    const finish = (err, value) => {
      if (done) return;
      done = true;
      cleanup();
      if (err) {
        destroyAll();
        reject(err);
        return;
      }
      resolve(value);
    };
    const onAbort = () => finish(abortError());
    if (signal?.aborted) return finish(abortError());
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => finish(new Error("route connect timeout")), Math.max(1, timeoutMs));
    sock = net.connect({ host: proxyHost, port: proxyPort });
    let head = Buffer.alloc(0);
    const onError = (e) => finish(e);
    sock.on("error", onError);
    sock.on("connect", () => {
      if (done) return;
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx === -1) {
        if (head.length > 65536) finish(new Error("route response too large"));
        return;
      }
      sock.removeListener("data", onData);
      const statusLine = head.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
      const code = Number((/^HTTP\/1\.[01] (\d{3})/.exec(statusLine) || [])[1] || 0);
      if (code !== 200) {
        finish(new Error(`route refused CONNECT: ${statusLine}`));
        return;
      }
      const rest = head.subarray(idx + 4);
      const secure = opts.secure ?? port === 443;
      if (secure) {
        tlsSock = tls.connect({
          socket: sock,
          servername: net.isIP(host) ? undefined : host,
        });
        tlsSock.on("error", (e) => finish(e));
        tlsSock.once("close", () => {
          if (!done) finish(new Error("route tunnel closed during TLS handshake"));
        });
        tlsSock.once("secureConnect", () => {
          if (rest.length) tlsSock.unshift(rest);
          finish(null, tlsSock);
        });
      } else {
        if (rest.length) sock.unshift(rest);
        finish(null, sock);
      }
    };
    sock.on("data", onData);
  });
}

function chunkedDecoder() {
  let buf = Buffer.alloc(0);
  let state = "size";
  let remaining = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      buf = Buffer.concat([buf, chunk]);
      try {
        for (;;) {
          if (state === "size") {
            const idx = buf.indexOf("\r\n");
            if (idx === -1) break;
            const line = buf.subarray(0, idx).toString("latin1").split(";")[0].trim();
            buf = buf.subarray(idx + 2);
            if (!line) throw new Error("bad chunk size");
            const size = parseInt(line, 16);
            if (!Number.isFinite(size) || size < 0) throw new Error("bad chunk size");
            if (size === 0) {
              state = "trailers";
              continue;
            }
            remaining = size;
            state = "data";
          } else if (state === "data") {
            if (!buf.length) break;
            const take = Math.min(remaining, buf.length);
            this.push(buf.subarray(0, take));
            buf = buf.subarray(take);
            remaining -= take;
            if (remaining === 0) state = "dataCRLF";
            else break;
          } else if (state === "dataCRLF") {
            if (buf.length < 2) break;
            if (buf[0] !== 0x0d || buf[1] !== 0x0a) throw new Error("bad chunk terminator");
            buf = buf.subarray(2);
            state = "size";
          } else if (state === "trailers") {
            const idx = buf.indexOf("\r\n");
            if (idx === -1) break;
            const line = buf.subarray(0, idx);
            buf = buf.subarray(idx + 2);
            if (!line.length) {
              state = "done";
              this.push(null);
              cb();
              return;
            }
          } else if (state === "done") {
            buf = Buffer.alloc(0);
            break;
          }
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      if (state === "done") return cb();
      // A truncated chunked body must surface as an error instead of ending as a short success.
      if (state === "size" && buf.length === 0) return cb(new Error("truncated chunked body"));
      cb(new Error("truncated chunked body"));
    },
  });
}

function lengthLimiter(length) {
  let left = length;
  return new Transform({
    transform(chunk, _enc, cb) {
      if (left <= 0) return cb();
      const take = Math.min(left, chunk.length);
      left -= take;
      this.push(chunk.subarray(0, take));
      cb();
    },
    flush(cb) {
      if (left > 0) return cb(new Error("truncated upstream response"));
      cb();
    },
  });
}

/**
 * Send one HTTP request to targetUrl through the local route proxy (CONNECT tunnel).
 * Resolves with the status line, lower-cased headers and a decoded body stream.
 */
function proxyRequest({ targetUrl, method, headers, body, proxyHost, proxyPort, timeoutMs = 45_000, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const url = new URL(targetUrl);
    const host = url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const payload = body ? Buffer.from(body) : null;
    const reqHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined || v === null) continue;
      reqHeaders[k.toLowerCase()] = String(v);
    }
    reqHeaders.host = url.host;
    reqHeaders.connection = "close";
    reqHeaders["accept-encoding"] = "identity";
    if (payload) reqHeaders["content-length"] = String(payload.length);
    else if (method !== "GET" && method !== "HEAD") reqHeaders["content-length"] = "0";

    let settled = false;
    let sock = null;
    let outStream = null;
    const connectAbort = new AbortController();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const destroySocket = (e) => {
      try {
        if (outStream && outStream !== sock) outStream.destroy(e);
      } catch {}
      try {
        sock?.destroy(e);
      } catch {}
    };
    const fail = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        connectAbort.abort(e);
      } catch {}
      destroySocket();
      reject(e);
    };
    const onAbort = () => {
      const e = abortError();
      if (!settled) return fail(e);
      destroySocket(e);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      fail(new Error("upstream request timeout"));
    }, timeoutMs);

    connectThroughProxy(proxyHost, proxyPort, host, port, Number(process.env.ZENDU_API_CONNECT_TIMEOUT_MS || 600_000), {
      secure: url.protocol === "https:",
      signal: connectAbort.signal,
    })
      .then((socket) => {
        if (settled) {
          try {
            socket.destroy();
          } catch {}
          return;
        }
        sock = socket;
        sock.on("error", (e) => {
          if (!settled) fail(e);
        });
        const path = url.pathname + url.search;
        let raw = `${method} ${path} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(reqHeaders)) raw += `${k}: ${v}\r\n`;
        raw += "\r\n";
        sock.write(raw, "latin1");
        if (payload) sock.write(payload);

        let head = Buffer.alloc(0);
        const onData = (chunk) => {
          head = Buffer.concat([head, chunk]);
          const idx = head.indexOf("\r\n\r\n");
          if (idx === -1) {
            if (head.length > 131072) {
              sock.destroy();
              fail(new Error("upstream response head too large"));
            }
            return;
          }
          sock.removeListener("data", onData);
          sock.removeListener("error", failListener);
          if (settled) return;
          settled = true;
          clearTimeout(timer);

          const lines = head.subarray(0, idx).toString("latin1").split("\r\n");
          const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(lines[0] || "") || [])[1] || 0);
          const respHeaders = {};
          for (const line of lines.slice(1)) {
            const at = line.indexOf(":");
            if (at === -1) continue;
            const key = line.slice(0, at).trim().toLowerCase();
            const val = line.slice(at + 1).trim();
            respHeaders[key] = respHeaders[key] ? `${respHeaders[key]}, ${val}` : val;
          }
          const rest = head.subarray(idx + 4);
          const source = sock;
          if (rest.length) source.unshift(rest);
          let stream = source;
          const te = (respHeaders["transfer-encoding"] || "").toLowerCase();
          if (te.includes("chunked")) stream = source.pipe(chunkedDecoder());
          else if (respHeaders["content-length"] !== undefined && Number.isFinite(Number(respHeaders["content-length"]))) {
            stream = source.pipe(lengthLimiter(Number(respHeaders["content-length"])));
          }
          outStream = stream;
          let streamClosed = false;
          // Body idle timeout so a stalled upstream cannot hold a request or socket forever.
          try {
            source.setTimeout(timeoutMs, () => source.destroy(new Error("upstream response timeout")));
          } catch {}
          source.on("error", (e) => {
            if (stream !== source && !stream.destroyed) stream.destroy(e);
            else if (stream === source && !stream.destroyed) stream.destroy(e);
          });
          source.on("close", () => {
            if (!source.readableEnded && !stream.destroyed && !streamClosed) {
              stream.destroy(new Error("upstream connection closed early"));
            }
          });
          stream.on("close", () => {
            streamClosed = true;
            signal?.removeEventListener("abort", onAbort);
            try {
              source.destroy();
            } catch {}
          });
          resolve({ status, headers: respHeaders, stream });
        };
        const failListener = (e) => {
          if (!settled) fail(e);
        };
        sock.on("error", failListener);
        sock.on("data", onData);
        sock.on("close", () => {
          if (!settled) fail(new Error("upstream closed before response"));
        });
      })
      .catch((e) => fail(e));
  });
}

async function readStream(stream, limit = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) {
      stream.destroy();
      throw new Error("upstream response too large");
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function* sseEvents(stream) {
  let buf = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    buf = (buf + chunk).replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const ev = parseSSE(raw);
      if (ev) yield ev;
    }
  }
  if (buf.trim()) {
    const ev = parseSSE(buf);
    if (ev) yield ev;
  }
}

function parseSSE(raw) {
  let event = "";
  const data = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      let part = line.slice(5);
      if (part.startsWith(" ")) part = part.slice(1);
      data.push(part);
    }
  }
  if (!data.length) return null;
  return { event, data: data.join("\n") };
}

/* ------------------------------------------------------------- route control */

class RouteControl {
  constructor({ proxyHost, proxyPort, controlPort, log }) {
    this.proxyHost = proxyHost;
    this.proxyPort = proxyPort;
    this.controlHost = "127.0.0.1";
    this.controlPort = controlPort;
    this.log = log;
    this.rotating = null;
    this.rotateAbort = null;
    this.rotateWaiters = 0;
  }

  /** Follow whichever ports the router reports (it can fall back to ephemeral ports). */
  applyStatus(st) {
    if (!st || typeof st !== "object") return st;
    const pp = Number(st.proxyPort);
    if (Number.isFinite(pp) && pp > 0) this.proxyPort = pp;
    const cp = Number(st.controlPort);
    if (Number.isFinite(cp) && cp > 0) this.controlPort = cp;
    return st;
  }

  control(method, path, timeoutMs = 5_000, payload = null, signal) {
    const raw = method === "POST" ? JSON.stringify(payload ?? {}) : null;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      let settled = false;
      let req = null;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value);
      };
      const onAbort = () => {
        const e = abortError();
        try {
          req?.destroy(e);
        } catch {}
        finish(e);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        const e = new Error("route control timeout");
        try {
          req?.destroy(e);
        } catch {}
        finish(e);
      }, Math.max(1, timeoutMs));
      try {
        req = http.request(
          {
            host: this.controlHost,
            port: this.controlPort,
            path,
            method,
            headers: raw
              ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) }
              : {},
          },
          (res) => {
            let out = "";
            res.setEncoding("utf8");
            res.on("data", (d) => (out += d));
            res.on("error", (e) => finish(e));
            res.on("end", () => {
              let body = out;
              try {
                body = JSON.parse(out);
              } catch {}
              if (res.statusCode >= 200 && res.statusCode < 300) return finish(null, { status: res.statusCode, body });
              const detail =
                (body && typeof body === "object" && (body.error || body.message)) || String(out || "").slice(0, 200);
              const e = new Error(`route control ${path} returned HTTP ${res.statusCode}${detail ? `: ${detail}` : ""}`);
              e.statusCode = res.statusCode;
              e.body = body;
              finish(e);
            });
          },
        );
        req.on("error", (e) => finish(e));
        if (raw) req.write(raw);
        req.end();
      } catch (e) {
        finish(e);
      }
    });
  }

  async status(signal) {
    try {
      const res = await this.control("GET", "/status", 2_000, null, signal);
      const st = this.applyStatus(res.body);
      return st && typeof st === "object" ? st : null;
    } catch (e) {
      if (isAbort(e)) throw e;
      return null;
    }
  }

  async ensure(signal) {
    const st = await this.status(signal);
    if (st) return st;
    if (signal?.aborted) throw abortError();
    await new Promise((resolve) => {
      let child;
      try {
        child = spawnHelper(["route-ensure", "--no-wait"], {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, ZENDUCODE_ENV: process.env.ZENDUCODE_ENV || "" },
          windowsHide: true,
        });
        child.unref();
      } catch {}
      resolve();
    });
    for (let i = 0; i < 160; i++) {
      const ok = await sleepAbortable(1_000, signal);
      if (!ok || signal?.aborted) throw abortError();
      const next = await this.status(signal);
      if (next) return next;
    }
    throw new Error("route router did not come up");
  }

  async waitForRotation(signal) {
    if (!this.rotating) return;
    try {
      await raceAbort(this.rotating, signal);
    } catch (e) {
      if (isAbort(e)) throw e;
      // A failed rotation is handled by the normal retry path; waiters only need it finished.
    }
  }

  /** Current rotation counter, so a request only rotates the route it actually failed on. */
  async generation(signal) {
    const st = await this.status(signal);
    return st && st.rotations !== undefined ? st.rotations : null;
  }

  async reportQuota(detail) {
    try {
      await this.control("POST", "/quota", 3_000, {
        alive: detail.alive,
        retryAfter: detail.retryAfter || 0,
        model: detail.model || null,
        status: detail.status || 0,
        message: detail.message || "",
        source: "api",
      });
    } catch {}
  }

  async _rotateRun(sinceGeneration, opts, controlSignal) {
    const timeoutMs = Math.max(5_000, Number(opts.timeoutMs || process.env.ZENDU_API_ROTATE_TIMEOUT_MS || 660_000));
    const path = `/rotate?timeoutMs=${Math.round(timeoutMs)}`;
    const isUnavailable = (e) =>
      e?.statusCode === 500 || /router returned HTTP 500|no clean exit|rotation unavailable/i.test(e?.message || "");

    const rotateOnce = async () => {
      const res = await this.control("POST", path, timeoutMs + 15_000, null, controlSignal);
      this.log(`route rotated -> ${res.body?.ip || "?"} (queue ${res.body?.queue ?? "?"})`);
      return res.body;
    };

    try {
      await this.ensure(controlSignal);
      // Another caller (engine or parallel API request) already swapped the exit after this
      // request was sent: just retry on the fresh active route instead of burning another exit.
      if (sinceGeneration !== null) {
        const st = await this.status(controlSignal);
        if (st && st.rotations !== undefined && st.rotations !== sinceGeneration) {
          this.log(`route already rotated (${sinceGeneration} -> ${st.rotations}); reusing ${st.ip || "?"}`);
          return { ok: true, ip: st.ip, alreadyRotated: true };
        }
      }
      return await rotateOnce();
    } catch (e) {
      if (isAbort(e)) throw e;
      if (isUnavailable(e)) {
        // A 500 from a live router means it could not produce a clean exit in time; hand that back
        // so the caller can wait for quota instead of spawning a second long rotation.
        this.log(`route rotation unavailable: ${e.message}`);
        throw e;
      }
      // The router may have been restarted between requests: ensure it, then retry once.
      this.log(`route control rotate failed (${e.message}); ensuring router and retrying`);
      try {
        await this.ensure(controlSignal);
        if (sinceGeneration !== null) {
          const st = await this.status(controlSignal);
          if (st && st.rotations !== undefined && st.rotations !== sinceGeneration) {
            return { ok: true, ip: st.ip, alreadyRotated: true };
          }
        }
        return await rotateOnce();
      } catch (e2) {
        if (isAbort(e2)) throw e2;
        if (isUnavailable(e2)) {
          this.log(`route rotation unavailable: ${e2.message}`);
          throw e2;
        }
        this.log(`route control retry failed (${e2.message}); falling back to helper`);
        const helperTimeout = Math.min(timeoutMs + 15_000, 120_000);
        await new Promise((resolve, reject) => {
          let child;
          let done = false;
          const finish = (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve();
          };
          const timer = setTimeout(() => {
            try {
              child?.kill("SIGKILL");
            } catch {}
            finish(new Error("route helper timed out"));
          }, helperTimeout);
          try {
            child = spawnHelper(["route", "--quiet"], {
              stdio: "ignore",
              env: process.env,
              windowsHide: true,
            });
          } catch (err) {
            return finish(err);
          }
          child.on("error", (err) => finish(err));
          child.on("close", (code) => finish(code === 0 ? null : new Error(`route helper exited ${code}`)));
        });
        await this.ensure(controlSignal);
        return { ok: true };
      }
    }
  }

  rotate(sinceGeneration = null, opts = {}) {
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(abortError());
    if (!this.rotating) {
      this.rotateWaiters = 0;
      this.rotateAbort = new AbortController();
      const run = this._rotateRun(sinceGeneration, opts, this.rotateAbort.signal);
      this.rotating = run.finally(() => {
        this.rotating = null;
        this.rotateAbort = null;
        this.rotateWaiters = 0;
      });
      this.rotating.catch(() => {});
    }
    this.rotateWaiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.rotateWaiters = Math.max(0, this.rotateWaiters - 1);
      if (this.rotateWaiters === 0 && this.rotateAbort && !this.rotateAbort.signal.aborted) {
        this.rotateAbort.abort(abortError());
      }
    };
    const waiting = this.rotating;
    if (!signal) return waiting.finally(() => release());
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        release();
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiting.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          release();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          release();
          reject(err);
        },
      );
    });
  }
}

/* ------------------------------------------------------ message translation */

function textFromBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  return content
    .filter((b) => b && (b.type === "text" || b.type === "input_text") && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function imagePart(block) {
  if (!block || block.type !== "image") return null;
  const source = block.source || {};
  if (source.type === "base64" && source.data) {
    return { type: "image_url", image_url: { url: `data:${source.media_type || "image/png"};base64,${source.data}` } };
  }
  if (source.type === "url" && source.url) return { type: "image_url", image_url: { url: source.url } };
  if (block.image_url) return block;
  return null;
}

/** Anthropic /v1/messages request -> OpenAI /chat/completions request. */
function anthropicToOpenAI(body, defaultModel) {
  const out = [];
  if (body.system !== undefined) {
    const sys = textFromBlocks(body.system);
    if (sys) out.push({ role: "system", content: sys });
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role === "assistant" ? "assistant" : "user";
    const content = msg.content;
    if (typeof content === "string") {
      out.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (role === "assistant") {
      const textParts = [];
      const toolCalls = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") textParts.push(block.text);
        else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id || randomID("call_"),
            type: "function",
            function: {
              name: block.name || "",
              arguments: JSON.stringify(block.input && typeof block.input === "object" ? block.input : {}),
            },
          });
        }
      }
      const assistant = { role: "assistant", content: textParts.join("") || null };
      if (toolCalls.length) assistant.tool_calls = toolCalls;
      if (assistant.content !== null || assistant.tool_calls) out.push(assistant);
      continue;
    }
    // User message: tool results become role=tool messages; text/image blocks become a user message.
    const userParts = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        userParts.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        const img = imagePart(block);
        if (img) userParts.push(img);
      } else if (block.type === "tool_result") {
        if (userParts.length) {
          out.push({
            role: "user",
            content: userParts.every((p) => p.type === "text") ? userParts.map((p) => p.text).join("\n") : userParts,
          });
          userParts.length = 0;
        }
        let resultText = "";
        if (typeof block.content === "string") resultText = block.content;
        else if (Array.isArray(block.content)) {
          resultText = block.content
            .map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : ""))
            .filter(Boolean)
            .join("\n");
        } else if (block.content != null) resultText = JSON.stringify(block.content);
        out.push({ role: "tool", tool_call_id: block.tool_use_id || "", content: resultText });
      }
    }
    if (userParts.length) {
      out.push({
        role: "user",
        content: userParts.every((p) => p.type === "text") ? userParts.map((p) => p.text).join("\n") : userParts,
      });
    }
  }

  const payload = {
    model: mapModel(body.model, defaultModel),
    messages: out,
    stream: Boolean(body.stream),
  };
  if (payload.stream) payload.stream_options = { include_usage: true };
  if (body.max_tokens != null) payload.max_tokens = body.max_tokens;
  if (body.temperature != null) payload.temperature = body.temperature;
  if (body.top_p != null) payload.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) payload.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools
      .filter((tool) => tool && typeof tool === "object")
      .map((tool) => {
        if (tool.type === "function" && tool.function) return tool;
        return {
          type: "function",
          function: {
            name: tool.name || "",
            description: tool.description || "",
            parameters: tool.input_schema || { type: "object", properties: {} },
          },
        };
      })
      .filter((tool) => tool.function && tool.function.name);
    if (!payload.tools.length) delete payload.tools;
  }
  if (body.tool_choice) {
    const tc = body.tool_choice;
    if (tc.type === "auto") payload.tool_choice = "auto";
    else if (tc.type === "any") payload.tool_choice = "required";
    else if (tc.type === "none") payload.tool_choice = "none";
    else if (tc.type === "tool" && tc.name) payload.tool_choice = { type: "function", function: { name: tc.name } };
  }
  return payload;
}

function mapStopReason(finish) {
  if (finish === "tool_calls" || finish === "function_call" || finish === "tool_use") return "tool_use";
  if (finish === "length" || finish === "max_tokens") return "max_tokens";
  if (finish === "stop" || finish === "end_turn") return "end_turn";
  return finish ? "end_turn" : null;
}

function openAIToAnthropicMessage(upstream, requestedModel) {
  const choice = (upstream.choices && upstream.choices[0]) || {};
  const message = choice.message || {};
  const content = [];
  if (typeof message.content === "string" && message.content.length) {
    content.push({ type: "text", text: message.content });
  } else if (Array.isArray(message.content)) {
    const txt = message.content
      .map((p) => (p && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("");
    if (txt) content.push({ type: "text", text: txt });
  }
  for (const call of message.tool_calls || []) {
    let input = {};
    try {
      input = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      input = {};
    }
    content.push({
      type: "tool_use",
      id: call.id || randomID("toolu_"),
      name: call.function?.name || "",
      input,
    });
  }
  const usage = upstream.usage || {};
  return {
    id: upstream.id ? `msg_${String(upstream.id).replace(/[^a-zA-Z0-9]/g, "").slice(0, 24)}` : randomID("msg_"),
    type: "message",
    role: "assistant",
    model: requestedModel || upstream.model || "zenducode",
    content,
    stop_reason: mapStopReason(choice.finish_reason) || (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
    },
  };
}

/** Map any client-supplied model name onto the pinned upstream model. */
function mapModel(requested, defaultModel) {
  const def = String(defaultModel || "opencode/deepseek-v4.1-flash-free");
  const strip = (m) => {
    const s = String(m || "").trim();
    if (!s) return "";
    const slash = s.indexOf("/");
    return slash === -1 ? s : s.slice(slash + 1);
  };
  const upstreamDefault = strip(def);
  const want = strip(requested);
  if (!want) return upstreamDefault;
  // Only pass through names that look like the pinned model or another plain upstream id; client
  // aliases such as gpt-*, claude-* or provider/... resolve to the pinned model instead of 404.
  if (want === upstreamDefault) return want;
  if (/deepseek[-_/]?v?4\.1[-_]flash[-_]?(1214|free)/i.test(String(requested || ""))) return upstreamDefault;
  if (/^(claude|gpt|o[0-9]|chatgpt|gemini|deepseek-chat|deepseek-reasoner)/i.test(want)) return upstreamDefault;
  if (requested && String(requested).includes("/") && !String(requested).startsWith("opencode/")) return upstreamDefault;
  if (/^[a-z0-9][a-z0-9._-]*$/i.test(want) && DEFAULT_FREE_MODELS.includes(want)) return want;
  return upstreamDefault;
}

/* --------------------------------------------------------------- API server */

export async function runApi(argv = []) {
  const opts = {
    host: process.env.ZENDU_API_HOST || "127.0.0.1",
    port: Number(process.env.ZENDU_API_PORT || 4000),
    model: process.env.ZENDU_API_MODEL || process.env.ZENDU_MODEL || "opencode/deepseek-v4.1-flash-free",
    apiKey: process.env.ZENDU_API_KEY || "",
    upstream:
      process.env.ZENDU_UPSTREAM ||
      process.env.ZENDU_API_UPSTREAM ||
      "https://opencode.ai/inference/openai/v1",
    upstreamKey: process.env.ZENDU_UPSTREAM_KEY || process.env.OPENCODE_API_KEY || "public",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--host") opts.host = argv[++i] || opts.host;
    else if (a === "--port" || a === "-p") opts.port = Number(argv[++i] || opts.port);
    else if (a === "--model" || a === "-m") opts.model = argv[++i] || opts.model;
    else if (a === "--api-key") opts.apiKey = argv[++i] || opts.apiKey;
    else if (a === "--upstream") opts.upstream = argv[++i] || opts.upstream;
    else if (a === "--help" || a === "-h") {
      console.log(`usage: zenducode api [--host 127.0.0.1] [--port 4000] [--model provider/id] [--api-key key]

OpenAI-compatible endpoints:
  GET  /v1/models
  POST /v1/chat/completions
Anthropic / Claude Code compatible endpoints:
  POST /v1/messages
  POST /v1/messages/count_tokens

Environment:
  ZENDU_API_HOST, ZENDU_API_PORT, ZENDU_API_KEY, ZENDU_API_MODEL, ZENDU_UPSTREAM, ZENDU_UPSTREAM_KEY`);
      return 0;
    }
  }
  const proxyHost = "127.0.0.1";
  let proxyPort = Number(process.env.ZENDU_WARP_PORT || 40000);
  let controlPort = Number(process.env.ZENDU_CONTROL_PORT || proxyPort + 1);
  const log = (msg) => {
    if (process.env.ZENDU_API_LOG === "0") return;
    console.log(`[zenducode-api] ${msg}`);
  };

  const route = new RouteControl({ proxyHost, proxyPort, controlPort, log });
  try {
    const st = await route.ensure();
    // The router may bind a different port when the configured one was busy; follow it.
    route.applyStatus(st);
    proxyPort = route.proxyPort;
    controlPort = route.controlPort;
  } catch (e) {
    console.error(`warning: local route router is not ready (${e.message}); requests will retry`);
  }

  const upstreamBase = opts.upstream.replace(/\/+$/, "");
  const defaultModel = opts.model;

  const authOK = (req) => {
    if (!opts.apiKey) return true;
    const auth = String(req.headers.authorization || "").trim();
    const xkey = String(req.headers["x-api-key"] || req.headers["api-key"] || "").trim();
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    const token = m ? m[1].trim() : "";
    return token === opts.apiKey || xkey === opts.apiKey;
  };

  const cors = (req, res) => {
    res.setHeader("access-control-allow-origin", req.headers.origin || "*");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", req.headers["access-control-request-headers"] || "*");
    res.setHeader("access-control-max-age", "600");
  };

  const sendJson = (res, status, value, extraHeaders = {}) => {
    if (res.headersSent || res.writableEnded) return;
    const data = JSON.stringify(value);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(data),
      ...extraHeaders,
    });
    res.end(data);
  };

  const openaiError = (res, status, message, type = "api_error", code = null, extra = {}, param = null) =>
    sendJson(res, status, { error: { message, type, param, code } }, extra);
  const anthropicError = (res, status, message, type = "api_error", extra = {}) =>
    sendJson(res, status, { type: "error", error: { type, message } }, extra);

  const readBody = (req, limit = 64 * 1024 * 1024) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        if (err) reject(err);
        else resolve(value);
      };
      req.on("data", (c) => {
        if (done) return;
        size += c.length;
        if (size > limit) {
          const e = new Error("request body too large");
          e.statusCode = 413;
          finish(e);
          try {
            req.destroy();
          } catch {}
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => finish(null, Buffer.concat(chunks).toString("utf8")));
      req.on("aborted", () => {
        const e = new Error("client disconnected");
        e.code = "ABORT_ERR";
        finish(e);
      });
      req.on("close", () => {
        if (!req.complete) {
          const e = new Error("client disconnected");
          e.code = "ABORT_ERR";
          finish(e);
        }
      });
      req.on("error", (e) => finish(e));
    });

  /** Normalise standby signals across router versions; unknown fields are not "available". */
  const standbyState = (st) => {
    if (!st || typeof st !== "object") return { known: false, available: false, sig: "" };
    const queue = Array.isArray(st.queue) ? st.queue : null;
    const queueSizeRaw = Number(st.queueSize);
    const queueSize = Number.isFinite(queueSizeRaw) ? queueSizeRaw : queue ? queue.length : null;
    let known = false;
    let available = false;
    const clean = [st.cleanStandby, st.cleanQueue, st.cleanQueueSize, st.cleanStandbyCount, st.standbyClean].find(
      (v) => v !== undefined && v !== null,
    );
    if (typeof clean === "boolean") {
      known = true;
      available = clean;
    } else if (typeof clean === "number") {
      known = true;
      available = clean > 0;
    } else if (Array.isArray(clean)) {
      known = true;
      available = clean.length > 0;
    } else if (typeof st.standby === "boolean") {
      known = true;
      available = st.standby && (queueSize === null || queueSize > 0);
    } else if (queueSize !== null) {
      known = true;
      available = queueSize > 0;
    }
    const sig = JSON.stringify({
      queue: queue
        ? queue
            .map((n) => `${n?.ip ?? n?.port ?? n?.slot ?? ""}:${n?.verifiedAt ?? ""}`)
            .sort()
        : null,
      standbyIp: st.standbyIp ?? null,
      queueSize,
      available,
    });
    return { known, available, sig };
  };

  /**
   * Hold the request until quota is confirmed alive, a clean standby appears/changes, the quota
   * window elapses, or the client disconnects. Unknown/legacy status fields never count as alive.
   */
  async function waitForQuota({ signal, retryAfter, maxS, standbyBaseline = "", ignoreStandby = false }) {
    const start = Date.now();
    const fallbackS = Math.min(Math.max(Number(retryAfter || 5), 1), maxS);
    let deadline = start + fallbackS * 1000 + 1_000;
    const hardDeadline = start + maxS * 1000 + 300_000;
    const pollMs = Math.max(100, Number(process.env.ZENDU_API_POLL_MS || 500));
    log(`upstream quota dry (retry-after ${retryAfter || "?"}s); holding request until ${new Date(deadline).toISOString()}`);
    for (;;) {
      if (signal?.aborted) return null;
      let st = null;
      try {
        st = await route.status(signal);
      } catch (e) {
        if (isAbort(e) || signal?.aborted) return null;
      }
      if (signal?.aborted) return null;
      const q = st?.quota;
      const now = Date.now();
      if (q?.alive === true) {
        log("router reports quota alive; retrying on active route");
        return { reason: "alive" };
      }
      if (!ignoreStandby) {
        const standby = standbyState(st);
        if (standby.available && standby.sig !== (standbyBaseline || "")) {
          log("clean standby available; waking held request");
          return { reason: "standby" };
        }
      }
      if (q?.alive === false && Number(q.until) > now) {
        // Fresh router-reported retry window; extend the wait if it moved beyond ours, bounded.
        const until = Number(q.until);
        if (until + 1_000 > deadline && until <= hardDeadline) deadline = until + 1_000;
      }
      if (now >= deadline) return { reason: "deadline" };
      const ok = await sleepAbortable(Math.min(Math.max(50, deadline - now), pollMs), signal);
      if (!ok) return null;
    }
  }

  /** Send one chat-completions request and transparently rotate+retry while the egress is spent. */
  async function upstreamChat(payload, { signal } = {}) {
    const body = JSON.stringify(payload);
    const headers = {
      authorization: `Bearer ${opts.upstreamKey}`,
      "content-type": "application/json",
      accept: payload.stream ? "text/event-stream" : "application/json",
      "user-agent": "opencode/2.5.1",
      "x-opencode-session": randomID("ses_"),
    };
    let rotations = 0;
    let longDryRotations = 0;
    let soft = 0;
    const MAX_ROTATIONS = Math.max(10, Number(process.env.ZENDU_API_MAX_ROTATIONS || 1000));
    const MAX_DRY_ROTATIONS = Math.max(1, Number(process.env.ZENDU_API_DRY_ROTATIONS || 3));
    const DRY_WAIT = process.env.ZENDU_API_DRY_WAIT !== "0";
    const DRY_WAIT_MAX_S = Math.max(60, Number(process.env.ZENDU_API_DRY_WAIT_MAX_S || 7200));
    const ROTATE_SHORT_MS = Math.max(5_000, Number(process.env.ZENDU_API_ROTATE_SHORT_MS || 30_000));

    const holdUntilReady = async ({ retryAfter, standbyBaseline = "", ignoreStandby = false }) => {
      if (!DRY_WAIT) return { aborted: false, ok: false };
      const woke = await waitForQuota({
        signal,
        retryAfter,
        maxS: DRY_WAIT_MAX_S,
        standbyBaseline,
        ignoreStandby,
      });
      if (!woke || signal?.aborted) return { aborted: true, ok: false };
      if (woke.reason === "alive") {
        longDryRotations = 0;
        return { aborted: false, ok: true };
      }
      longDryRotations = 0;
      log("quota window elapsed; rotating to a freshly verified exit and retrying");
      try {
        await route.rotate(null, { timeoutMs: ROTATE_SHORT_MS, signal });
      } catch (e) {
        if (isAbort(e) || signal?.aborted) return { aborted: true, ok: false };
        log(`rotation after quota wake is still waiting: ${e.message}; retrying on active exit`);
      }
      return { aborted: false, ok: true };
    };

    for (;;) {
      if (signal?.aborted) return { aborted: true };
      // Any request that arrives while another rotation is in flight waits here, so it always
      // leaves on the fresh route instead of racing the spent one.
      try {
        await route.waitForRotation(signal);
      } catch (e) {
        if (isAbort(e) || signal?.aborted) return { aborted: true };
      }
      let generation = null;
      try {
        generation = await route.generation(signal);
      } catch (e) {
        if (isAbort(e) || signal?.aborted) return { aborted: true };
      }
      if (signal?.aborted) return { aborted: true };
      // A router with no active exit (cold start, or pool-wide quota dry with no clean standby)
      // would otherwise queue this TCP connection on the front port until proxyRequest times out.
      // Hold it through the same quota-window logic instead, and rotate when a clean exit appears.
      try {
        const rst = await route.status(signal);
        if (rst && rst.ready === false) {
          if (!DRY_WAIT) {
            return { error: { status: 429, message: "no clean exit ready yet" } };
          }
          log("router has no active exit yet; holding request");
          const held = await holdUntilReady({ retryAfter: Number(rst.quota?.retryAfter || 5) });
          if (held.aborted) return { aborted: true };
          if (!held.ok) return { error: { status: 429, message: "no clean exit ready yet" } };
          try {
            const again = await route.status(signal);
            if (again && again.ready === false) {
              await route.rotate(null, { timeoutMs: ROTATE_SHORT_MS, signal });
            }
          } catch (e) {
            if (isAbort(e) || signal?.aborted) return { aborted: true };
          }
          continue;
        }
      } catch (e) {
        if (isAbort(e) || signal?.aborted) return { aborted: true };
      }
      let res;
      try {
        res = await proxyRequest({
          targetUrl: `${upstreamBase}/chat/completions`,
          method: "POST",
          headers,
          body,
          proxyHost: route.proxyHost,
          proxyPort: route.proxyPort,
          timeoutMs: Number(process.env.ZENDU_API_UPSTREAM_TIMEOUT_MS || 120_000),
          signal,
        });
      } catch (e) {
        if (signal?.aborted || isAbort(e)) return { aborted: true };
        if (soft < 4) {
          soft++;
          const ok = await sleepAbortable(800 * soft, signal);
          if (!ok) return { aborted: true };
          continue;
        }
        return { error: { status: 502, message: `upstream unreachable: ${e.message}` } };
      }
      if (res.status === 200) {
        await route.reportQuota({ alive: true, status: 200, model: payload.model });
        return res;
      }
      let text = "";
      const onReadAbort = () => res.stream.destroy(abortError());
      signal?.addEventListener("abort", onReadAbort, { once: true });
      try {
        text = await readStream(res.stream, 2 * 1024 * 1024);
      } catch {
      } finally {
        signal?.removeEventListener("abort", onReadAbort);
      }
      if (signal?.aborted) return { aborted: true };
      if (isQuota(res.status, text)) {
        const retryAfter = parseRetryAfter(res.headers["retry-after"]);
        const message = (() => {
          try {
            const p = JSON.parse(text);
            return p?.error?.message || p?.message || "";
          } catch {
            return text.slice(0, 300);
          }
        })();
        await route.reportQuota({ alive: false, status: res.status, retryAfter, model: payload.model, message });
        let st = null;
        try {
          st = await route.status(signal);
        } catch (e) {
          if (isAbort(e) || signal?.aborted) return { aborted: true };
        }
        if (signal?.aborted) return { aborted: true };
        const standby = standbyState(st);
        const hasStandby = standby.available;
        const longWindow = retryAfter >= 60;

        if (!DRY_WAIT) {
          if (rotations < MAX_ROTATIONS) {
            rotations++;
            log(`upstream quota (${res.status}${retryAfter ? `, retry-after ${retryAfter}s` : ""}); rotating route and retrying (${rotations}/${MAX_ROTATIONS})`);
            try {
              await route.rotate(generation, { timeoutMs: ROTATE_SHORT_MS, signal });
            } catch (e) {
              if (isAbort(e) || signal?.aborted) return { aborted: true };
              return { error: { status: res.status, message: message || `upstream quota hit and no clean exit ready` } };
            }
            continue;
          }
          return { error: { status: res.status, message: message || `upstream quota limit (HTTP ${res.status})` } };
        }

        // A confirmed clean standby should be used immediately, even when the retry window is
        // huge. Long-window failures are capped per request so a stale/legacy queue cannot be
        // burned in a tight rotation loop.
        const canRotate = rotations < MAX_ROTATIONS && (!longWindow || longDryRotations < MAX_DRY_ROTATIONS);
        if (hasStandby && canRotate) {
          rotations++;
          if (longWindow) longDryRotations++;
          log(`upstream quota (${res.status}${retryAfter ? `, retry-after ${retryAfter}s` : ""}); rotating to clean standby and retrying (${rotations}/${MAX_ROTATIONS})`);
          try {
            await route.rotate(generation, { timeoutMs: ROTATE_SHORT_MS, signal });
          } catch (e) {
            if (isAbort(e) || signal?.aborted) return { aborted: true };
            log(`no clean exit ready (${e.message})`);
            const held = await holdUntilReady({
              retryAfter,
              standbyBaseline: standby.sig,
              ignoreStandby: longDryRotations >= MAX_DRY_ROTATIONS,
            });
            if (held.aborted) return { aborted: true };
            if (!held.ok) return { error: { status: res.status, message: message || `upstream quota hit and no clean exit ready` } };
          }
          continue;
        }

        if (!hasStandby || longWindow) {
          // No standby, or the per-request long-window rotation budget is spent: hold until
          // quota is confirmed alive, a standby changes/arrives, or the window elapses.
          const held = await holdUntilReady({
            retryAfter,
            standbyBaseline: longWindow && hasStandby ? standby.sig : "",
            ignoreStandby: longWindow && hasStandby && longDryRotations >= MAX_DRY_ROTATIONS,
          });
          if (held.aborted) return { aborted: true };
          if (held.ok) continue;
        }

        if (rotations < MAX_ROTATIONS) {
          rotations++;
          log(`upstream quota (${res.status}${retryAfter ? `, retry-after ${retryAfter}s` : ""}); rotating route and retrying (${rotations}/${MAX_ROTATIONS})`);
          try {
            await route.rotate(generation, { timeoutMs: ROTATE_SHORT_MS, signal });
          } catch (e) {
            if (isAbort(e) || signal?.aborted) return { aborted: true };
            return { error: { status: res.status, message: message || `upstream quota hit and no clean exit ready` } };
          }
          continue;
        }
        return { error: { status: res.status, message: message || `upstream quota limit (HTTP ${res.status})` } };
      }
      if ([500, 502, 503, 504].includes(res.status) && soft < 4) {
        soft++;
        const ok = await sleepAbortable(1_000 * soft, signal);
        if (!ok) return { aborted: true };
        continue;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {}
      const message =
        parsed?.error?.message || parsed?.message || text.slice(0, 2000) || `upstream returned ${res.status}`;
      return { error: { status: res.status, message, body: parsed } };
    }
  }

  async function handleOpenAIChat(req, res, body) {
    const requestedModel = body.model || defaultModel;
    const payload = { ...body, model: mapModel(body.model, defaultModel) };
    if (payload.stream) payload.stream_options = { ...(payload.stream_options || {}), include_usage: true };
    else delete payload.stream_options;
    const ac = new AbortController();
    const abort = () => {
      if (!ac.signal.aborted) ac.abort();
    };
    res.once("close", () => {
      if (!res.writableEnded) abort();
    });
    req.once("aborted", abort);
    const result = await upstreamChat(payload, { signal: ac.signal });
    if (result.aborted || ac.signal.aborted) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {}
      }
      return;
    }
    if (result.error) {
      const status = result.error.status || 502;
      const upstream = result.error.body?.error && typeof result.error.body.error === "object" ? result.error.body.error : {};
      const type =
        typeof upstream.type === "string" && upstream.type
          ? upstream.type
          : status === 401
            ? "authentication_error"
            : status === 400 || status === 422
              ? "invalid_request_error"
              : status === 429
                ? "rate_limit_error"
                : "api_error";
      const code = upstream.code ?? result.error.body?.code ?? null;
      const param = upstream.param ?? result.error.body?.param ?? null;
      return openaiError(res, status, result.error.message, type, code, {}, param);
    }
    const up = result;
    if (!payload.stream) {
      let text;
      try {
        text = await readStream(up.stream);
      } catch (e) {
        if (ac.signal.aborted || res.writableEnded) return;
        return openaiError(res, 502, `upstream read failed: ${e.message}`);
      }
      if (ac.signal.aborted || res.writableEnded) return;
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return openaiError(res, 502, "upstream returned a non-JSON response");
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return openaiError(res, 502, "upstream returned an unexpected response shape");
      }
      json.model = requestedModel;
      return sendJson(res, 200, json);
    }
    if (res.writableEnded || res.destroyed) {
      try {
        up.stream.destroy();
      } catch {}
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    let aborted = false;
    res.on("close", () => {
      aborted = true;
      try {
        up.stream.destroy();
      } catch {}
    });
    try {
      for await (const chunk of up.stream) {
        if (aborted) break;
        res.write(chunk);
      }
    } catch (e) {
      if (!aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: { message: e.message, type: "api_error" } })}\n\n`);
      }
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }

  async function handleAnthropicMessages(req, res, body) {
    const requestedModel = body.model || defaultModel;
    const payload = anthropicToOpenAI(body, defaultModel);
    const ac = new AbortController();
    const abort = () => {
      if (!ac.signal.aborted) ac.abort();
    };
    res.once("close", () => {
      if (!res.writableEnded) abort();
    });
    req.once("aborted", abort);
    const result = await upstreamChat(payload, { signal: ac.signal });
    if (result.aborted || ac.signal.aborted) {
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {}
      }
      return;
    }
    if (result.error) {
      const status = result.error.status || 502;
      const type =
        status === 429
          ? "rate_limit_error"
          : status === 401
            ? "authentication_error"
            : status === 403
              ? "permission_error"
              : status === 404
                ? "not_found_error"
                : status === 413
                  ? "request_too_large"
                  : status === 400 || status === 422
                    ? "invalid_request_error"
                    : status === 529
                      ? "overloaded_error"
                      : "api_error";
      return anthropicError(res, status, result.error.message, type);
    }
    const up = result;
    if (!payload.stream) {
      let text;
      try {
        text = await readStream(up.stream);
      } catch (e) {
        if (ac.signal.aborted || res.writableEnded) return;
        return anthropicError(res, 502, `upstream read failed: ${e.message}`, "api_error");
      }
      if (ac.signal.aborted || res.writableEnded) return;
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return anthropicError(res, 502, "upstream returned a non-JSON response", "api_error");
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return anthropicError(res, 502, "upstream returned an unexpected response shape", "api_error");
      }
      return sendJson(res, 200, openAIToAnthropicMessage(json, requestedModel));
    }
    if (res.writableEnded || res.destroyed) {
      try {
        up.stream.destroy();
      } catch {}
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const msgID = randomID("msg_");
    const send = (event, data) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason = null;
    let nextBlock = 0;
    let textBlock = -1;
    let textClosed = true;
    let sawTool = false;
    let failed = false;
    const toolBlocks = new Map(); // upstream tool index -> { blockIndex, started, id, name, pending }
    let aborted = false;
    res.on("close", () => {
      aborted = true;
      try {
        up.stream.destroy();
      } catch {}
    });

    send("message_start", {
      type: "message_start",
      message: {
        id: msgID,
        type: "message",
        role: "assistant",
        model: requestedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    const closeText = () => {
      if (textBlock !== -1 && !textClosed) {
        send("content_block_stop", { type: "content_block_stop", index: textBlock });
        textClosed = true;
      }
    };

    const startTool = (state) => {
      if (state.started) return;
      if (!state.name) return;
      closeText();
      state.started = true;
      state.blockIndex = nextBlock++;
      send("content_block_start", {
        type: "content_block_start",
        index: state.blockIndex,
        content_block: { type: "tool_use", id: state.id || randomID("toolu_"), name: state.name, input: {} },
      });
      for (const pending of state.pending) {
        send("content_block_delta", {
          type: "content_block_delta",
          index: state.blockIndex,
          delta: { type: "input_json_delta", partial_json: pending },
        });
      }
      state.pending = [];
    };

    try {
      for await (const ev of sseEvents(up.stream)) {
        if (aborted) break;
        const raw = ev.data.trim();
        if (!raw) continue;
        if (raw === "[DONE]") break;
        let chunk;
        try {
          chunk = JSON.parse(raw);
        } catch {
          continue;
        }
        if (chunk.error) {
          failed = true;
          send("error", {
            type: "error",
            error: { type: "api_error", message: chunk.error.message || "upstream error" },
          });
          break;
        }
        const usage = chunk.usage;
        if (usage) {
          if (usage.prompt_tokens != null) inputTokens = usage.prompt_tokens;
          if (usage.completion_tokens != null) outputTokens = usage.completion_tokens;
        }
        const choice = (chunk.choices && chunk.choices[0]) || null;
        if (!choice) continue;
        const delta = choice.delta || {};
        if (typeof delta.content === "string" && delta.content.length) {
          if (textBlock === -1 || textClosed) {
            textBlock = nextBlock++;
            textClosed = false;
            send("content_block_start", {
              type: "content_block_start",
              index: textBlock,
              content_block: { type: "text", text: "" },
            });
          }
          send("content_block_delta", {
            type: "content_block_delta",
            index: textBlock,
            delta: { type: "text_delta", text: delta.content },
          });
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          sawTool = true;
          for (const tc of delta.tool_calls) {
            if (!tc) continue;
            const key = tc.index ?? 0;
            let state = toolBlocks.get(key);
            if (!state) {
              state = {
                started: false,
                blockIndex: -1,
                id: tc.id || randomID("toolu_"),
                name: "",
                pending: [],
              };
              toolBlocks.set(key, state);
            }
            if (tc.id) state.id = tc.id;
            if (tc.function?.name) state.name += tc.function.name;
            const args = tc.function?.arguments;
            if (typeof args === "string" && args.length) {
              if (state.started) {
                send("content_block_delta", {
                  type: "content_block_delta",
                  index: state.blockIndex,
                  delta: { type: "input_json_delta", partial_json: args },
                });
              } else {
                state.pending.push(args);
              }
            }
            startTool(state);
          }
        }
        if (choice.finish_reason) stopReason = mapStopReason(choice.finish_reason);
      }
    } catch (e) {
      if (!aborted) {
        failed = true;
        send("error", { type: "error", error: { type: "api_error", message: e.message } });
      }
    }

    if (aborted) return;
    if (failed) {
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    // Close any tool block whose name arrived only in the final chunk.
    for (const state of toolBlocks.values()) startTool(state);
    closeText();
    const openBlocks = [];
    if (textBlock !== -1 && !textClosed) openBlocks.push(textBlock);
    for (const state of toolBlocks.values()) if (state.started) openBlocks.push(state.blockIndex);
    openBlocks.sort((a, b) => a - b);
    for (const index of openBlocks) {
      send("content_block_stop", { type: "content_block_stop", index });
    }
    if (!stopReason) stopReason = sawTool ? "tool_use" : "end_turn";
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    });
    send("message_stop", { type: "message_stop" });
    if (!res.writableEnded && !res.destroyed) res.end();
  }

  function modelEntry(id, created, upstream) {
    return {
      id,
      object: "model",
      type: "model",
      display_name: id,
      created,
      created_at: new Date(created * 1000).toISOString(),
      owned_by: "zenducode",
      ...(upstream ? { upstream } : {}),
    };
  }

  function modelList(configured) {
    const strip = (m) => {
      const s = String(m || "");
      const slash = s.indexOf("/");
      return slash === -1 ? s : s.slice(slash + 1);
    };
    const ids = [configured, ...DEFAULT_FREE_MODELS.map((m) => `opencode/${m}`)];
    const seen = new Set();
    const data = [];
    const created = Math.floor(Date.now() / 1000);
    for (const id of ids) {
      const key = strip(id);
      if (seen.has(key)) continue;
      seen.add(key);
      data.push(modelEntry(id, created, key));
    }
    return {
      object: "list",
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data[data.length - 1]?.id ?? null,
    };
  }

  const readJsonObject = async (req) => {
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch (e) {
      const err = new Error(`invalid JSON body: ${e.message}`);
      err.statusCode = 400;
      throw err;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const err = new Error("JSON body must be an object");
      err.statusCode = 400;
      throw err;
    }
    return body;
  };

  const server = http.createServer(async (req, res) => {
    cors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url || "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (req.method === "GET" && (path === "/" || path === "/health" || path === "/v1/health")) {
        return sendJson(res, 200, {
          status: "ok",
          service: "zenducode-api",
          model: defaultModel,
          endpoints: ["/v1/models", "/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens"],
        });
      }
      if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
        if (!authOK(req)) return openaiError(res, 401, "invalid API key", "authentication_error");
        return sendJson(res, 200, modelList(defaultModel));
      }
      if (req.method === "GET" && path.startsWith("/v1/models/")) {
        if (!authOK(req)) return openaiError(res, 401, "invalid API key", "authentication_error");
        let id;
        try {
          id = decodeURIComponent(path.slice("/v1/models/".length));
        } catch {
          return openaiError(res, 400, "invalid model id", "invalid_request_error");
        }
        return sendJson(res, 200, modelEntry(id, Math.floor(Date.now() / 1000)));
      }
      if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
        if (!authOK(req)) return openaiError(res, 401, "invalid API key", "authentication_error");
        let body;
        try {
          body = await readJsonObject(req);
        } catch (e) {
          if (isAbort(e)) return;
          const status = e.statusCode || 400;
          return openaiError(res, status, status === 413 ? "request body too large" : e.message, "invalid_request_error");
        }
        return await handleOpenAIChat(req, res, body);
      }
      if (req.method === "POST" && path === "/v1/messages") {
        if (!authOK(req)) return anthropicError(res, 401, "invalid API key", "authentication_error");
        let body;
        try {
          body = await readJsonObject(req);
        } catch (e) {
          if (isAbort(e)) return;
          const status = e.statusCode || 400;
          return anthropicError(
            res,
            status,
            status === 413 ? "request body too large" : e.message,
            status === 413 ? "request_too_large" : "invalid_request_error",
          );
        }
        return await handleAnthropicMessages(req, res, body);
      }
      if (req.method === "POST" && path === "/v1/messages/count_tokens") {
        if (!authOK(req)) return anthropicError(res, 401, "invalid API key", "authentication_error");
        let body;
        try {
          body = await readJsonObject(req);
        } catch (e) {
          if (isAbort(e)) return;
          const status = e.statusCode || 400;
          return anthropicError(
            res,
            status,
            status === 413 ? "request body too large" : e.message,
            status === 413 ? "request_too_large" : "invalid_request_error",
          );
        }
        const chars = JSON.stringify({
          system: body.system,
          messages: body.messages,
          tools: body.tools,
        }).length;
        return sendJson(res, 200, { input_tokens: Math.max(1, Math.ceil(chars / 4)) });
      }
      if (path.startsWith("/v1/messages")) {
        if (!authOK(req)) return anthropicError(res, 401, "invalid API key", "authentication_error");
        return anthropicError(res, 404, `unknown endpoint: ${path}`, "not_found_error");
      }
      if (!authOK(req)) return openaiError(res, 401, "invalid API key", "authentication_error");
      return openaiError(res, 404, `unknown endpoint: ${path}`, "not_found_error");
    } catch (e) {
      if (isAbort(e) || e?.code === "ABORT_ERR") {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {}
        }
        return;
      }
      log(`request failed: ${e.stack || e.message}`);
      if (!res.headersSent) {
        if (path.startsWith("/v1/messages") && !path.includes("count_tokens"))
          return anthropicError(res, 500, e.message, "api_error");
        return openaiError(res, 500, e.message, "api_error");
      }
      try {
        res.end();
      } catch {}
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  const addr = server.address();
  const shownHost = opts.host === "0.0.0.0" ? "127.0.0.1" : opts.host;
  console.log(`ZenduCode API listening on http://${shownHost}:${addr.port} (OpenAI + Anthropic compatible)`);
  console.log(`model ${defaultModel} · route http://${proxyHost}:${proxyPort} · upstream ${upstreamBase}`);
  console.log("OpenAI base:    http://" + shownHost + ":" + addr.port + "/v1");
  console.log("Anthropic base: http://" + shownHost + ":" + addr.port);
  const shutdown = () => {
    try {
      server.close();
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise(() => {});
  return 0;
}

export const testing = {
  anthropicToOpenAI,
  openAIToAnthropicMessage,
  mapModel,
  mapStopReason,
  isQuota,
  sseEvents,
  chunkedDecoder,
  proxyRequest,
};
