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
const randomID = (prefix) => `${prefix}${crypto.randomBytes(12).toString("hex")}`;

const QUOTA_RE =
  /FreeUsageLimit|FreeLimit|free usage|usage limit|quota (exceeded|reached|exhausted)|limit reached|out of credits|insufficient (quota|credits|balance)/i;
const isQuota = (status, text) => status === 402 || status === 429 || QUOTA_RE.test(text || "");

const DEFAULT_FREE_MODELS = [
  // Wire ids from https://opencode.ai/inference/openai/v1/models
  "deepseek-v4.1-flash-free", // DeepSeek V4.1 Flash 1214 Free (canonical deepseek/deepseek-v4.1-flash-1214)
  "big-pickle",
  "mimo-v2.6-flash-free",
];

/* ------------------------------------------------------------ proxy transport */

function connectThroughProxy(proxyHost, proxyPort, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        try {
          sock.destroy();
        } catch {}
        reject(err);
        return;
      }
      resolve(value);
    };
    const sock = net.connect({ host: proxyHost, port: proxyPort });
    const timer = setTimeout(() => finish(new Error("route connect timeout")), timeoutMs);
    let head = Buffer.alloc(0);
    const onError = (e) => finish(e);
    sock.on("error", onError);
    sock.on("connect", () => {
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
      if (port === 443) {
        const secure = tls.connect({ socket: sock, servername: host });
        secure.on("error", (e) => finish(e));
        secure.once("secureConnect", () => {
          if (rest.length) secure.unshift(rest);
          finish(null, secure);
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
            const size = parseInt(line, 16);
            if (!Number.isFinite(size)) throw new Error("bad chunk size");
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
      cb();
    },
  });
}

/**
 * Send one HTTP request to targetUrl through the local route proxy (CONNECT tunnel).
 * Resolves with the status line, lower-cased headers and a decoded body stream.
 */
function proxyRequest({ targetUrl, method, headers, body, proxyHost, proxyPort, timeoutMs = 45_000 }) {
  return new Promise((resolve, reject) => {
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
    const fail = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    };
    let sock;
    const timer = setTimeout(() => {
      try {
        sock?.destroy();
      } catch {}
      fail(new Error("upstream request timeout"));
    }, timeoutMs);

    connectThroughProxy(proxyHost, proxyPort, host, port, Number(process.env.ZENDU_API_CONNECT_TIMEOUT_MS || 600_000))
      .then((socket) => {
        sock = socket;
        if (settled) {
          try {
            sock.destroy();
          } catch {}
          return;
        }
        sock.on("error", fail);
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
          sock.removeListener("error", fail);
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
          let stream = source;
          const te = (respHeaders["transfer-encoding"] || "").toLowerCase();
          if (te.includes("chunked")) stream = source.pipe(chunkedDecoder());
          else if (respHeaders["content-length"] !== undefined && Number.isFinite(Number(respHeaders["content-length"]))) {
            stream = source.pipe(lengthLimiter(Number(respHeaders["content-length"])));
          }
          // End the source when the client destroys the stream, so a cancelled call frees the socket.
          stream.on("close", () => {
            try {
              source.destroy();
            } catch {}
          });
          source.on("error", () => {});
          if (rest.length) source.unshift(rest);
          resolve({ status, headers: respHeaders, stream });
        };
        sock.on("data", onData);
      })
      .catch(fail);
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
    buf += chunk.replace(/\r\n/g, "\n");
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
  }

  control(method, path, timeoutMs = 5_000) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: this.controlHost,
          port: this.controlPort,
          path,
          method,
          headers: method === "POST" ? { "content-type": "application/json", "content-length": 2 } : {},
          timeout: timeoutMs,
        },
        (res) => {
          let out = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (out += d));
          res.on("end", () => {
            let body = out;
            try {
              body = JSON.parse(out);
            } catch {}
            if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, body });
            else reject(new Error(`route control ${path} returned ${res.statusCode}`));
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("route control timeout")));
      req.on("error", reject);
      if (method === "POST") req.write("{}");
      req.end();
    });
  }

  async status() {
    try {
      return (await this.control("GET", "/status", 2_000)).body;
    } catch {
      return null;
    }
  }

  async ensure() {
    const st = await this.status();
    // The daemon is enough: its front proxy queues connections while a clean exit is being
    // prepared, so requests do not need to wait for ready here.
    if (st) return st;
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
      await sleep(1_000);
      const next = await this.status();
      if (next) return next;
    }
    throw new Error("route router did not come up");
  }

  async waitForRotation() {
    if (this.rotating) {
      try {
        await this.rotating;
      } catch {}
    }
  }

  /** Current rotation counter, so a request only rotates the route it actually failed on. */
  async generation() {
    const st = await this.status();
    return st && st.rotations !== undefined ? st.rotations : null;
  }

  rotate(sinceGeneration = null) {
    if (this.rotating) return this.rotating;
    this.rotating = (async () => {
      try {
        await this.ensure();
        // Another caller (engine or parallel API request) already swapped the exit after this
        // request was sent: just retry on the fresh active route instead of burning another exit.
        if (sinceGeneration !== null) {
          const st = await this.status();
          if (st && st.rotations !== undefined && st.rotations !== sinceGeneration) {
            this.log(`route already rotated (${sinceGeneration} -> ${st.rotations}); reusing ${st.ip || "?"}`);
            return { ok: true, ip: st.ip, alreadyRotated: true };
          }
        }
        const res = await this.control("POST", "/rotate", Number(process.env.ZENDU_API_ROTATE_TIMEOUT_MS || 660_000));
        this.log(`route rotated -> ${res.body?.ip || "?"} (queue ${res.body?.queue ?? "?"})`);
        return res.body;
      } catch (e) {
        // The router may have been restarted between requests: try once more through the helper CLI.
        this.log(`route control rotate failed (${e.message}); falling back to helper`);
        await new Promise((resolve, reject) => {
          const child = spawnHelper(["route", "--quiet"], {
            stdio: "ignore",
            env: process.env,
            windowsHide: true,
          });
          child.on("error", reject);
          child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`route helper exited ${code}`))));
        });
        await this.ensure();
        return { ok: true };
      } finally {
        this.rotating = null;
      }
    })();
    return this.rotating;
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
  for (const msg of body.messages || []) {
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
        if (!block) continue;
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
      if (!block) continue;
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
  if (body.stop_sequences && body.stop_sequences.length) payload.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools.map((tool) => {
      if (tool.type === "function" && tool.function) return tool;
      return {
        type: "function",
        function: {
          name: tool.name,
          description: tool.description || "",
          parameters: tool.input_schema || { type: "object", properties: {} },
        },
      };
    });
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
  if (finish === "tool_calls" || finish === "function_call") return "tool_use";
  if (finish === "length") return "max_tokens";
  if (finish === "stop") return "end_turn";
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
  const quietLog = process.env.ZENDU_API_LOG === "1";
  const log = (msg) => {
    if (quietLog) console.log(`[zenducode-api] ${msg}`);
  };

  const route = new RouteControl({ proxyHost, proxyPort, controlPort, log });
  try {
    const st = await route.ensure();
    // The router may bind a different port when the configured one was busy; follow it.
    if (st?.proxyPort) {
      proxyPort = st.proxyPort;
      route.proxyPort = proxyPort;
    }
    if (st?.controlPort) {
      controlPort = st.controlPort;
      route.controlPort = controlPort;
    }
  } catch (e) {
    console.error(`warning: local route router is not ready (${e.message}); requests will retry`);
  }

  const upstreamBase = opts.upstream.replace(/\/+$/, "");
  const defaultModel = opts.model;

  const authOK = (req) => {
    if (!opts.apiKey) return true;
    const auth = String(req.headers.authorization || "");
    const xkey = String(req.headers["x-api-key"] || req.headers["api-key"] || "");
    return auth === `Bearer ${opts.apiKey}` || xkey === opts.apiKey;
  };

  const cors = (req, res) => {
    res.setHeader("access-control-allow-origin", req.headers.origin || "*");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "*");
  };

  const sendJson = (res, status, value, extraHeaders = {}) => {
    const data = JSON.stringify(value);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(data),
      ...extraHeaders,
    });
    res.end(data);
  };

  const openaiError = (res, status, message, type = "api_error", code = null) =>
    sendJson(res, status, { error: { message, type, param: null, code } });
  const anthropicError = (res, status, message, type = "api_error") =>
    sendJson(res, status, { type: "error", error: { type, message } });

  const readBody = (req, limit = 64 * 1024 * 1024) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error("request body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  /** Send one chat-completions request and transparently rotate+retry while the egress is spent. */
  async function upstreamChat(payload) {
    const body = JSON.stringify(payload);
    const headers = {
      authorization: `Bearer ${opts.upstreamKey}`,
      "content-type": "application/json",
      accept: payload.stream ? "text/event-stream" : "application/json",
      "user-agent": "opencode/2.5.1",
      "x-opencode-session": randomID("ses_"),
    };
    let rotations = 0;
    let soft = 0;
    let dryStreak = 0;
    let waitedDry = false;
    const MAX_ROTATIONS = Math.max(10, Number(process.env.ZENDU_API_MAX_ROTATIONS || 100));
    const DRY_WAIT = process.env.ZENDU_API_DRY_WAIT !== "0";
    const DRY_WAIT_MAX_S = Math.max(60, Number(process.env.ZENDU_API_DRY_WAIT_MAX_S || 7200));
    for (;;) {
      // Any request that arrives while another rotation is in flight waits here, so it always
      // leaves on the fresh route instead of racing the spent one.
      await route.waitForRotation();
      const generation = await route.generation();
      let res;
      try {
        res = await proxyRequest({
          targetUrl: `${upstreamBase}/chat/completions`,
          method: "POST",
          headers,
          body,
          proxyHost,
          proxyPort,
          timeoutMs: Number(process.env.ZENDU_API_UPSTREAM_TIMEOUT_MS || 120_000),
        });
      } catch (e) {
        if (soft < 3) {
          soft++;
          await sleep(800 * soft);
          continue;
        }
        return { error: { status: 502, message: `upstream unreachable: ${e.message}` } };
      }
      if (res.status === 200) return res;
      let text = "";
      try {
        text = await readStream(res.stream, 2 * 1024 * 1024);
      } catch {}
      if (isQuota(res.status, text) && rotations < MAX_ROTATIONS) {
        const retryAfter = Number(res.headers["retry-after"] || 0);
        // When every exit comes back spent with a long retry-after, the quota is dry for the
        // whole pool, not just this IP. Stop burning identities and wait out the window once.
        if (DRY_WAIT && retryAfter >= 60) dryStreak++;
        else dryStreak = 0;
        if (DRY_WAIT && !waitedDry && dryStreak >= 3 && retryAfter <= DRY_WAIT_MAX_S) {
          waitedDry = true;
          dryStreak = 0;
          const waitS = Math.min(retryAfter, DRY_WAIT_MAX_S) + 2;
          log(`upstream quota dry on every exit (retry-after ${retryAfter}s); holding request ${waitS}s`);
          await sleep(waitS * 1000);
          continue;
        }
        rotations++;
        log(`upstream quota (${res.status}); rotating route and retrying (${rotations}/${MAX_ROTATIONS})`);
        try {
          await route.rotate(generation);
        } catch (e) {
          log(`rotation waiting for a clean exit: ${e.message}`);
          await sleep(1_000);
        }
        continue;
      }
      if ([500, 502, 503, 504].includes(res.status) && soft < 3) {
        soft++;
        await sleep(1_000 * soft);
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
    const result = await upstreamChat(payload);
    if (result.error) {
      return openaiError(res, result.error.status || 502, result.error.message, result.error.body?.error?.type || "api_error");
    }
    const up = result;
    if (!payload.stream) {
      let text;
      try {
        text = await readStream(up.stream);
      } catch (e) {
        return openaiError(res, 502, `upstream read failed: ${e.message}`);
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return openaiError(res, 502, "upstream returned a non-JSON response");
      }
      if (json.model) json.model = requestedModel;
      return sendJson(res, 200, json);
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
      if (!aborted) {
        res.write(`data: ${JSON.stringify({ error: { message: e.message, type: "api_error" } })}\n\n`);
      }
    }
    res.end();
  }

  async function handleAnthropicMessages(req, res, body) {
    const requestedModel = body.model || defaultModel;
    const payload = anthropicToOpenAI(body, defaultModel);
    const result = await upstreamChat(payload);
    if (result.error) {
      const type =
        result.error.status === 429
          ? "rate_limit_error"
          : result.error.status === 401
            ? "authentication_error"
            : result.error.status === 400
              ? "invalid_request_error"
              : "api_error";
      return anthropicError(res, result.error.status || 502, result.error.message, type);
    }
    const up = result;
    if (!payload.stream) {
      let text;
      try {
        text = await readStream(up.stream);
      } catch (e) {
        return anthropicError(res, 502, `upstream read failed: ${e.message}`, "api_error");
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        return anthropicError(res, 502, "upstream returned a non-JSON response", "api_error");
      }
      return sendJson(res, 200, openAIToAnthropicMessage(json, requestedModel));
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const msgID = randomID("msg_");
    const send = (event, data) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason = null;
    let nextBlock = 0;
    let textBlock = -1;
    let sawTool = false;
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

    const startTool = (state) => {
      if (state.started) return;
      if (!state.name) return;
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
          if (textBlock === -1) {
            textBlock = nextBlock++;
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
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const key = tc.index ?? 0;
            sawTool = true;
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
        send("error", { type: "error", error: { type: "api_error", message: e.message } });
      }
    }

    if (aborted) return;
    // Close any tool block whose name arrived only in the final chunk.
    for (const state of toolBlocks.values()) startTool(state);
    const openBlocks = [];
    if (textBlock !== -1) openBlocks.push(textBlock);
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
    res.end();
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
      data.push({ id, object: "model", created, owned_by: "zenducode", upstream: key });
    }
    return { object: "list", data };
  }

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
        const id = decodeURIComponent(path.slice("/v1/models/".length));
        return sendJson(res, 200, { id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "zenducode" });
      }
      if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
        if (!authOK(req)) return openaiError(res, 401, "invalid API key", "authentication_error");
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch (e) {
          return openaiError(res, 400, `invalid JSON body: ${e.message}`, "invalid_request_error");
        }
        return await handleOpenAIChat(req, res, body);
      }
      if (req.method === "POST" && path === "/v1/messages") {
        if (!authOK(req)) return anthropicError(res, 401, "invalid API key", "authentication_error");
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch (e) {
          return anthropicError(res, 400, `invalid JSON body: ${e.message}`, "invalid_request_error");
        }
        return await handleAnthropicMessages(req, res, body);
      }
      if (req.method === "POST" && path === "/v1/messages/count_tokens") {
        if (!authOK(req)) return anthropicError(res, 401, "invalid API key", "authentication_error");
        let body = {};
        try {
          body = JSON.parse(await readBody(req));
        } catch {}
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
