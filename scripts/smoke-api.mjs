#!/usr/bin/env node
/**
 * End-to-end smoke test for the embedded API server against a local mock upstream and
 * a local mock route router. No external network, no real usque, works on Linux and Windows.
 *
 *   node scripts/smoke-api.mjs ./zenducode-linux-x64
 */
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";

const exe = path.resolve(process.argv[2] || "packages/cli/dist/cli-linux-x64/bin/zenducode");
if (!fs.existsSync(exe)) {
  console.error(`missing executable: ${exe}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) =>
  new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve(srv.address().port));
  });

// ------------------------------------------------------------------ mock upstream
const upstream = {
  requests: 0,
  models: [],
  auth: [],
  headers: [],
  bodies: [],
  failNext: 0,
  retryAfter: 0,
  mode: "ok",
  openStreams: 0,
  abortedStreams: 0,
};
const upstreamServer = http.createServer((req, res) => {
  const reqPath = (() => {
    try {
      return new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      return String(req.url || "");
    }
  })();
  if (req.method !== "POST" || !reqPath.startsWith("/v1/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    upstream.requests++;
    upstream.auth.push(String(req.headers.authorization || ""));
    upstream.headers.push({ ...req.headers });
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
    upstream.bodies.push(body);
    upstream.models.push(body.model);
    if (upstream.failNext > 0) {
      upstream.failNext--;
      const payload = JSON.stringify({
        type: "error",
        error: { type: "FreeUsageLimitError", message: "Free usage limit reached." },
      });
      res.writeHead(429, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        ...(upstream.retryAfter ? { "retry-after": String(upstream.retryAfter) } : {}),
      });
      res.end(payload);
      return;
    }
    if (String(upstream.mode).startsWith("error")) {
      const status = Number(upstream.mode.slice(5).split("_")[0]) || 400;
      const message =
        upstream.mode === "error400limit"
          ? "maximum context length limit reached"
          : upstream.mode === "error400"
            ? "bad request from mock"
            : `upstream ${status} from mock`;
      const type = status === 400 ? "invalid_request_error" : status === 401 ? "authentication_error" : "server_error";
      const payload = JSON.stringify({ error: { message, type } });
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    const wantsTool = raw.includes("__tool__");
    const wantsLength = raw.includes("__length__");
    if (body.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      if (raw.includes("__hang__")) {
        upstream.openStreams++;
        res.on("close", () => {
          upstream.openStreams = Math.max(0, upstream.openStreams - 1);
          if (!res.writableEnded) upstream.abortedStreams++;
        });
        res.write(
          "data: " +
            JSON.stringify({
              id: "chatcmpl-mock",
              model: body.model,
              choices: [{ index: 0, delta: { role: "assistant", content: "part" } }],
            }) +
            "\n\n",
        );
        return;
      }
      let chunks;
      if (wantsTool) {
        chunks = [
          {
            id: "chatcmpl-mock",
            model: body.model,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [{ index: 0, id: "call_mock", type: "function", function: { name: "ping", arguments: "" } }],
                },
              },
            ],
          },
          {
            id: "chatcmpl-mock",
            model: body.model,
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }] } }],
          },
          {
            id: "chatcmpl-mock",
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          },
        ];
      } else if (wantsLength) {
        chunks = [
          { id: "chatcmpl-mock", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "trun" } }] },
          { id: "chatcmpl-mock", model: body.model, choices: [{ index: 0, delta: { content: "cated" } }] },
          {
            id: "chatcmpl-mock",
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "length" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          },
        ];
      } else {
        chunks = [
          { id: "chatcmpl-mock", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "hel" } }] },
          { id: "chatcmpl-mock", model: body.model, choices: [{ index: 0, delta: { content: "lo" } }] },
          {
            id: "chatcmpl-mock",
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          },
        ];
      }
      for (const c of chunks) res.write("data: " + JSON.stringify(c) + "\n\n");
      res.end("data: [DONE]\n\n");
      return;
    }
    const payload = JSON.stringify({
      id: "chatcmpl-mock",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [
        wantsTool
          ? {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "call_mock", type: "function", function: { name: "ping", arguments: '{"x":1}' } }],
              },
              finish_reason: "tool_calls",
            }
          : wantsLength
            ? { index: 0, message: { role: "assistant", content: "truncated" }, finish_reason: "length" }
            : { index: 0, message: { role: "assistant", content: "hello from mock" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
    });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  });
});

// ------------------------------------------------------------------ mock route router
const router = {
  rotations: 0,
  ip: "203.0.113.10",
  ready: true,
  queueLength: 1,
  queueVerifiedAt: 1700000000000,
  quota: { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" },
  quotaReports: 0,
  legacy: false,
  rotateDelayMs: 0,
  rotateStarted: 0,
  rotateAborts: 0,
  statusProxyPort: null,
  frontPort: 0,
  controlPort: 0,
};
const controlServer = http.createServer((req, res) => {
  const send = (status, obj) => {
    const data = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
    res.end(data);
  };
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/status") {
    const proxyPort = router.statusProxyPort || router.frontPort;
    if (router.legacy) {
      return send(200, {
        ready: true,
        ip: router.ip,
        proxyPort,
        controlPort: router.controlPort,
        rotations: router.rotations,
        updatedAt: Date.now(),
      });
    }
    const q = router.quota;
    return send(200, {
      ready: router.ready,
      ip: router.ready ? router.ip : null,
      proxyPort,
      controlPort: router.controlPort,
      rotations: router.rotations,
      standby: router.queueLength > 0,
      standbyIp: router.queueLength > 0 ? `203.0.113.${10 + router.rotations}` : null,
      queue: Array.from({ length: router.queueLength }, (_, i) => ({
        slot: i,
        port: 5000 + i,
        ip: `203.0.113.${10 + i}`,
        verifiedAt: router.queueVerifiedAt,
      })),
      queueSize: router.queueLength,
      targetQueue: 4,
      quota: {
        ...q,
        fresh: q.until > Date.now(),
        dry: q.alive === false,
        retryAt: q.until ? new Date(q.until).toISOString() : null,
      },
      pool: {
        dry: q.alive === false && q.until > Date.now(),
        until: q.until,
        dryStreak: q.alive === false ? 1 : 0,
      },
      updatedAt: Date.now(),
    });
  }
  if (req.method === "POST" && url.pathname === "/rotate") {
    req.resume();
    router.rotateStarted++;
    const finishRotate = () => {
      router.rotations++;
      router.ready = true;
      router.ip = `203.0.113.${10 + (router.rotations % 200)}`;
      send(200, { ok: true, ip: router.ip, rotations: router.rotations, queue: router.queueLength });
    };
    if (router.rotateDelayMs > 0) {
      let sent = false;
      const timer = setTimeout(() => {
        if (sent) return;
        sent = true;
        finishRotate();
      }, router.rotateDelayMs);
      res.on("close", () => {
        if (!sent && !res.writableEnded) {
          clearTimeout(timer);
          router.rotateAborts++;
        }
      });
      return;
    }
    finishRotate();
    return;
  }
  if (req.method === "POST" && url.pathname === "/quota") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      router.quotaReports++;
      const retryAfter = Number(body.retryAfter || 0);
      router.quota = {
        alive: body.alive === true ? true : body.alive === false ? false : null,
        retryAfter,
        until: body.alive === false && retryAfter > 0 ? Date.now() + retryAfter * 1000 : 0,
        checkedAt: Date.now(),
        model: body.model || null,
        source: body.source || "api",
        status: Number(body.status || 0),
        message: String(body.message || ""),
      };
      send(200, { ok: true, quota: router.quota });
    });
    return;
  }
  send(404, { error: "not found" });
});

// Minimal CONNECT tunnel proxy (same shape as the real router's front port).
let upstreamPort = 0;
const frontStats = { first: 0, second: 0 };
function makeFrontServer(key) {
  return net.createServer((client) => {
    frontStats[key]++;
    client.on("error", () => {});
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf("\r\n\r\n");
      if (idx === -1) return;
      client.removeListener("data", onData);
      client.pause();
      const headerBlock = head.subarray(0, idx).toString("latin1");
      const lines = headerBlock.split("\r\n");
      const line = lines[0] || "";
      const connect = /^CONNECT\s+([^:]+):(\d+)/i.exec(line);
      const absolute = /^([A-Z]+)\s+http:\/\/[^/\s]+(\/[^\s]*)?\s+HTTP\/(1\.[01])$/i.exec(line);
      if (!connect && !absolute) {
        client.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
        return;
      }
      const rest = head.subarray(idx + 4);
      const backend = net.connect({ host: "127.0.0.1", port: upstreamPort }, () => {
        if (connect) {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (rest.length) backend.write(rest);
        } else {
          lines[0] = `${absolute[1]} ${absolute[2] || "/"} HTTP/${absolute[3]}`;
          const rewritten = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
          backend.write(rest.length ? Buffer.concat([rewritten, rest]) : rewritten);
        }
        client.pipe(backend);
        backend.pipe(client);
        client.resume();
      });
      backend.on("error", () => client.destroy());
      client.on("close", () => backend.destroy());
      backend.on("close", () => client.destroy());
    };
    client.on("data", onData);
  });
}
const frontServer = makeFrontServer("first");
const frontServer2 = makeFrontServer("second");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function waitForAPI(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error("API did not start");
}

const API_KEY = "smoke-test-key";
const authHeaders = { authorization: `Bearer ${API_KEY}` };

async function postJson(port, pathname, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, text, json };
}

async function waitUntil(pred, timeoutMs = 5_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function withTimeout(promise, ms, label = "operation") {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function resetRouterQuota() {
  router.quota = { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" };
  router.legacy = false;
  router.rotateDelayMs = 0;
  router.statusProxyPort = null;
}

async function main() {
  upstreamPort = await listen(upstreamServer);
  router.frontPort = await listen(frontServer);
  const front2Port = await listen(frontServer2);
  router.controlPort = await listen(controlServer);
  const apiPort = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zenducode-smoke-"));
  const envFile = path.join(tmp, "empty.env");
  fs.writeFileSync(envFile, "");

  const apiArgs = [
    "api",
    "--host",
    "127.0.0.1",
    "--port",
    String(apiPort),
    "--api-key",
    API_KEY,
    "--model",
    "opencode/deepseek-v4.1-flash-free",
    "--upstream",
    `http://127.0.0.1:${upstreamPort}/v1`,
  ];
  const isScript = /\.(mjs|js)$/i.test(exe);
  const childEnv = {
    ...process.env,
    ZENDUCODE_ENV: envFile,
    ZENDU_STATE_DIR: path.join(tmp, "state"),
    ZENDU_ROUTE_BACKEND: "rootless",
    ZENDU_WARP_PORT: String(router.frontPort),
    ZENDU_CONTROL_PORT: String(router.controlPort),
    ZENDU_API_LOG: "1",
    ...(isScript ? { ZENDU_EMBEDDED: "0" } : {}),
  };
  // Force sidecar fetches through the mock route proxy even on loopback.
  for (const key of [
    "NO_PROXY",
    "no_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    delete childEnv[key];
  }
  const child = spawn(
    isScript ? process.execPath : exe,
    isScript ? [exe, ...apiArgs] : apiArgs,
    {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let logs = "";
  child.stdout.on("data", (d) => (logs += d.toString()));
  child.stderr.on("data", (d) => (logs += d.toString()));

  try {
    await waitForAPI(apiPort);

    // Auth checks
    const noAuth = await fetch(`http://127.0.0.1:${apiPort}/v1/models`);
    assert.equal(noAuth.status, 401, "models must require auth when --api-key is set");
    const models = await fetch(`http://127.0.0.1:${apiPort}/v1/models`, { headers: authHeaders });
    assert.equal(models.status, 200);
    const modelList = await models.json();
    assert.ok(modelList.data.some((m) => m.id.includes("deepseek-v4.1-flash-free")), "models list missing target model");

    // OpenAI non-stream: quota 429 on standby -> rotate -> retry succeeds, no visible error.
    upstream.failNext = 1;
    upstream.retryAfter = 1;
    router.queueLength = 1;
    router.quota = { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" };
    const rotationsBefore = router.rotations;
    const chat = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek/deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "hi" }], max_tokens: 16 },
      authHeaders,
    );
    assert.equal(chat.res.status, 200, `openai chat failed: ${chat.text}\n${logs}`);
    assert.equal(chat.json.object, "chat.completion");
    assert.equal(chat.json.choices[0].message.content, "hello");
    assert.equal(chat.json.model, "deepseek/deepseek-v4.1-flash-1214");
    assert.equal(chat.json.usage.total_tokens, 7, "aggregated usage missing");
    assert.ok(router.rotations > rotationsBefore, "quota 429 must rotate route");
    assert.equal(upstream.models.at(-1), "deepseek-v4.1-flash-free", "wire model must be pinned");
    assert.ok(router.quotaReports >= 2, "API must report dry and alive quota state to router");

    // Upstream must see the exact official client fingerprint and one streaming contract.
    assert.ok(upstream.headers.length >= 2, "quota retry must issue a second upstream request");
    const quotaAttempts = upstream.headers.slice(-2);
    const fpHeaders = quotaAttempts.at(-1);
    assert.equal(fpHeaders["x-opencode-client"], "cli");
    assert.equal(fpHeaders["x-opencode-project"], "18e62f0f6d18dec370f659f7c62e5b994dabda71");
    assert.match(String(fpHeaders["user-agent"]), /^opencode\/latest\/[^/]+\/cli$/);
    assert.equal(fpHeaders["authorization"], "Bearer public");
    const sid = fpHeaders["x-opencode-session"];
    assert.match(String(sid), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    for (const header of ["x-opencode-session-id", "x-session-affinity", "x-session-id"]) {
      assert.equal(fpHeaders[header], sid, `${header} must match the canonical session id`);
    }
    const firstAttemptSid = quotaAttempts[0]["x-opencode-session"];
    assert.notEqual(firstAttemptSid, sid, "quota rotation must rotate the session id");
    const fpBody = upstream.bodies.at(-1);
    assert.equal(fpBody.stream, true, "upstream must always be streamed");
    assert.equal(fpBody.stream_options?.include_usage, true);
    assert.equal(fpBody.messages[0].role, "system");
    assert.ok(fpBody.messages[0].content.length > 50_000, "official agent system prompt missing");
    assert.deepEqual(
      fpBody.tools.map((t) => t.function.name).sort(),
      ["bash", "glob", "grep", "read"],
      "fingerprint tool quartet missing",
    );
    for (const tool of fpBody.tools) {
      assert.equal(tool.function.description, "This tool is currently unavailable and must not be used.");
    }
    assert.equal(fpBody.tool_choice, "none", "no-tool request must set tool_choice none");

    // OpenAI stream
    const stream = await fetch(`http://127.0.0.1:${apiPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    assert.equal(stream.status, 200);
    const streamText = await stream.text();
    assert.ok(streamText.includes("hel") && streamText.includes("lo"), "stream missing deltas");
    assert.ok(streamText.includes("[DONE]"), "stream missing DONE");

    // Anthropic non-stream + x-api-key auth
    const msg = await postJson(
      apiPort,
      "/v1/messages",
      {
        model: "claude-sonnet-4-5",
        max_tokens: 32,
        system: "be terse",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [{ name: "ping", description: "ping", input_schema: { type: "object", properties: {} } }],
      },
      { "x-api-key": API_KEY },
    );
    assert.equal(msg.res.status, 200, `anthropic messages failed: ${msg.text}\n${logs}`);
    assert.equal(msg.json.type, "message");
    assert.equal(msg.json.content[0].text, "hello");
    assert.equal(msg.json.stop_reason, "end_turn");

    // Anthropic stream
    const anthStream = await postJson(
      apiPort,
      "/v1/messages",
      { model: "claude-sonnet-4-5", max_tokens: 32, stream: true, messages: [{ role: "user", content: "hi" }] },
      authHeaders,
    );
    assert.equal(anthStream.res.status, 200);
    assert.ok(anthStream.text.includes("event: message_start"), "anthropic stream missing message_start");
    assert.ok(anthStream.text.includes("text_delta"), "anthropic stream missing text_delta");
    assert.ok(anthStream.text.includes("event: message_stop"), "anthropic stream missing message_stop");

    // Anthropic tool_use non-stream
    const toolMsg = await postJson(
      apiPort,
      "/v1/messages",
      {
        model: "claude-sonnet-4-5",
        max_tokens: 32,
        messages: [{ role: "user", content: "__tool__" }],
        tools: [{ name: "ping", input_schema: { type: "object", properties: { x: { type: "number" } } } }],
      },
      authHeaders,
    );
    assert.equal(toolMsg.res.status, 200);
    assert.equal(toolMsg.json.stop_reason, "tool_use");
    const toolBlock = toolMsg.json.content.find((b) => b.type === "tool_use");
    assert.ok(toolBlock && toolBlock.name === "ping" && toolBlock.input.x === 1, "anthropic tool_use missing");

    // Anthropic tool_use stream
    const toolStream = await postJson(
      apiPort,
      "/v1/messages",
      {
        model: "claude-sonnet-4-5",
        max_tokens: 32,
        stream: true,
        messages: [{ role: "user", content: "__tool__" }],
        tools: [{ name: "ping", input_schema: { type: "object", properties: {} } }],
      },
      authHeaders,
    );
    assert.equal(toolStream.res.status, 200);
    assert.ok(toolStream.text.includes("tool_use"), "anthropic stream tool_use start missing");
    assert.ok(toolStream.text.includes("input_json_delta"), "anthropic stream input_json_delta missing");
    assert.ok(toolStream.text.includes('"stop_reason":"tool_use"'), "anthropic stream stop_reason tool_use missing");

    // count_tokens
    const count = await postJson(
      apiPort,
      "/v1/messages/count_tokens",
      { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "count these tokens please" }] },
      authHeaders,
    );
    assert.equal(count.res.status, 200);
    assert.ok(count.json.input_tokens >= 1);

    // Long retry window with an empty queue must still rotate and succeed immediately.
    upstream.failNext = 1;
    upstream.retryAfter = 3600;
    router.queueLength = 0;
    router.quota = { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" };
    const rotBeforeDry = router.rotations;
    const started = Date.now();
    const rotated = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "rotate now" }] },
      authHeaders,
    );
    const rotatedMs = Date.now() - started;
    assert.equal(rotated.res.status, 200, `dry-rotate request failed: ${rotated.text}\n${logs}`);
    assert.equal(rotated.json.choices[0].message.content, "hello");
    assert.ok(rotatedMs < 3_000, `long retry-after held the request for ${rotatedMs}ms`);
    assert.ok(router.rotations > rotBeforeDry, "quota 429 must rotate even with an empty queue");

    // Non-quota upstream error passes through once, no infinite loop or rotation storm.
    upstream.mode = "error400";
    const rotationsBeforeErr = router.rotations;
    const bad = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "bad" }] },
      authHeaders,
    );
    assert.equal(bad.res.status, 400);
    assert.equal(bad.json.error.message, "bad request from mock");
    assert.equal(router.rotations, rotationsBeforeErr, "400 must not rotate the route");
    upstream.mode = "ok";

    // ---------------------------------------------------------------- extended coverage
    // Long retry window + clean standby must rotate and succeed immediately (no window hold).
    resetRouterQuota();
    upstream.failNext = 1;
    upstream.retryAfter = 3600;
    router.queueLength = 1;
    const rotBeforeStandby = router.rotations;
    const fastStart = Date.now();
    const fast = await withTimeout(
      postJson(
        apiPort,
        "/v1/chat/completions",
        { model: "gpt-4o", messages: [{ role: "user", content: "standby fast" }] },
        authHeaders,
      ),
      5_000,
      "standby long-window request",
    );
    assert.equal(fast.res.status, 200, `standby 429 failed: ${fast.text}\n${logs}`);
    assert.equal(fast.json.choices[0].message.content, "hello");
    assert.ok(Date.now() - fastStart < 3_000, "long retry window with standby waited instead of rotating");
    assert.ok(router.rotations > rotBeforeStandby, "standby rotation expected");
    assert.equal(upstream.models.at(-1), "deepseek-v4.1-flash-free", "gpt alias failed to map to pinned model");

    // Repeated quota hits rotate to a fresh route and fresh session for every attempt.
    resetRouterQuota();
    upstream.failNext = 2;
    upstream.retryAfter = 3600;
    router.queueLength = 1;
    const rotBeforeMulti = router.rotations;
    const headersBeforeMulti = upstream.headers.length;
    const multi = await withTimeout(
      postJson(
        apiPort,
        "/v1/chat/completions",
        { model: "big-pickle", messages: [{ role: "user", content: "two quota hits" }] },
        authHeaders,
      ),
      8_000,
      "multi-quota rotation",
    );
    assert.equal(multi.res.status, 200, `multi-quota request failed: ${multi.text}\n${logs}`);
    assert.ok(router.rotations >= rotBeforeMulti + 2, "each quota hit must rotate the route");
    const multiHeaders = upstream.headers.slice(headersBeforeMulti);
    assert.equal(multiHeaders.length, 3, "two quota hits must produce three upstream attempts");
    const multiSids = multiHeaders.map((h) => h["x-opencode-session"]);
    assert.equal(new Set(multiSids).size, 3, "every quota retry must use a fresh session id");
    assert.equal(upstream.models.at(-1), "big-pickle", "big-pickle should pass through as a free model");

    // Router with no active exit (cold/dry pool): request triggers activation and succeeds.
    resetRouterQuota();
    router.ready = false;
    router.queueLength = 0;
    const rotBeforeNoActive = router.rotations;
    const noActiveStart = Date.now();
    const noActive = await withTimeout(
      postJson(
        apiPort,
        "/v1/chat/completions",
        { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "activate for request" }] },
        authHeaders,
      ),
      5_000,
      "no-active activation",
    );
    assert.equal(noActive.res.status, 200, `no-active request failed: ${noActive.text}\n${logs}`);
    assert.ok(router.rotations > rotBeforeNoActive, "no-active request must rotate to a fresh exit");
    assert.equal(router.ready, true, "rotation should restore active route readiness");
    assert.ok(Date.now() - noActiveStart < 3_000, "no-active request waited instead of activating");

    // Legacy /status (no quota/queue/standby): quota still rotates immediately, never holds.
    resetRouterQuota();
    router.legacy = true;
    router.queueLength = 1;
    upstream.failNext = 1;
    upstream.retryAfter = 3600;
    const rotBeforeLegacy = router.rotations;
    const legacyStart = Date.now();
    const legacy = await withTimeout(
      postJson(
        apiPort,
        "/v1/chat/completions",
        { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "legacy rotate" }] },
        authHeaders,
      ),
      5_000,
      "legacy legacy-status request",
    );
    assert.equal(legacy.res.status, 200, `legacy-status request failed: ${legacy.text}\n${logs}`);
    assert.ok(router.rotations > rotBeforeLegacy, "legacy status must still rotate on quota");
    assert.ok(Date.now() - legacyStart < 3_000, "legacy status must not hold on retry-after");

    // Client abort during route rotation aborts the control request promptly.
    resetRouterQuota();
    router.queueLength = 1;
    upstream.failNext = 1;
    upstream.retryAfter = 3600;
    router.rotateDelayMs = 5_000;
    const abortRotBefore = router.rotateStarted;
    const rotateAc = new AbortController();
    const rotatePromise = fetch(`http://127.0.0.1:${apiPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "abort rotate" }] }),
      signal: rotateAc.signal,
    })
      .then((r) => r.text())
      .catch((e) => e);
    await waitUntil(() => router.rotateStarted > abortRotBefore, 2_000, "rotate request start");
    const abortRotStart = Date.now();
    rotateAc.abort();
    const rotateErr = await withTimeout(rotatePromise, 2_000, "rotate abort");
    assert.ok(rotateErr && rotateErr.name === "AbortError", "expected client abort during rotation");
    assert.ok(Date.now() - abortRotStart < 1_500, "client abort during rotation was not prompt");
    await waitUntil(() => router.rotateAborts > 0, 2_000, "router control request abort");
    router.rotateDelayMs = 0;

    // finish_reason length -> Anthropic max_tokens and OpenAI passthrough.
    resetRouterQuota();
    router.queueLength = 1;
    upstream.mode = "ok";
    const lenOpenAI = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "__length__" }] },
      authHeaders,
    );
    assert.equal(lenOpenAI.res.status, 200);
    assert.equal(lenOpenAI.json.choices[0].finish_reason, "length");
    const lenAnth = await postJson(
      apiPort,
      "/v1/messages",
      { model: "claude-sonnet-4-5", max_tokens: 4, messages: [{ role: "user", content: "__length__" }] },
      authHeaders,
    );
    assert.equal(lenAnth.res.status, 200);
    assert.equal(lenAnth.json.stop_reason, "max_tokens", "length must map to max_tokens");
    assert.equal(lenAnth.json.content[0].text, "truncated");
    const lenStream = await postJson(
      apiPort,
      "/v1/messages",
      { model: "claude-sonnet-4-5", max_tokens: 4, stream: true, messages: [{ role: "user", content: "__length__" }] },
      authHeaders,
    );
    assert.equal(lenStream.res.status, 200);
    assert.ok(lenStream.text.includes('"stop_reason":"max_tokens"'), "streamed length must map to max_tokens");
    assert.equal(upstream.bodies.at(-1).stream_options?.include_usage, true, "Anthropic stream must request usage");

    // Anthropic request translation: system blocks, tools, tool_choice, stop_sequences, tool_result.
    const translationBefore = upstream.bodies.length;
    const translated = await postJson(
      apiPort,
      "/v1/messages",
      {
        model: "claude-sonnet-4-5",
        max_tokens: 64,
        temperature: 0.2,
        system: [{ type: "text", text: "sys rules" }],
        stop_sequences: ["STOP"],
        tools: [{ name: "ping", description: "ping tool", input_schema: { type: "object", properties: { x: { type: "number" } } } }],
        tool_choice: { type: "any" },
        messages: [
          { role: "user", content: [{ type: "text", text: "call ping" }] },
          {
            role: "assistant",
            content: [
              { type: "text", text: "calling" },
              { type: "tool_use", id: "toolu_1", name: "ping", input: { x: 1 } },
            ],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "1" }] }] },
        ],
      },
      { "x-api-key": API_KEY },
    );
    assert.equal(translated.res.status, 200, `translation request failed: ${translated.text}\n${logs}`);
    assert.ok(upstream.bodies.length > translationBefore);
    const sent = upstream.bodies.at(-1);
    assert.equal(sent.model, "deepseek-v4.1-flash-free");
    assert.equal(sent.messages[0].role, "system");
    assert.ok(sent.messages[0].content.length > 50_000, "official agent system prompt missing");
    assert.ok(sent.messages[0].content.endsWith("\n\nsys rules"), "caller system prompt not appended to official prompt");
    const assistantMsg = sent.messages.find((m) => m.role === "assistant");
    assert.ok(assistantMsg?.tool_calls?.[0]?.function?.name === "ping", "Anthropic tool_use not translated");
    const toolResultMsg = sent.messages.find((m) => m.role === "tool");
    assert.equal(toolResultMsg?.tool_call_id, "toolu_1");
    assert.equal(toolResultMsg?.content, "1");
    assert.equal(sent.tools[0].type, "function");
    assert.equal(sent.tools[0].function.name, "ping");
    assert.equal(sent.tool_choice, "required");
    assert.deepEqual(sent.stop, ["STOP"]);
    assert.equal(sent.max_tokens, 64);
    assert.equal(sent.temperature, 0.2);

    // Auth + CORS + routing/validation edge cases.
    const wrongAuth = await fetch(`http://127.0.0.1:${apiPort}/v1/models`, {
      headers: { authorization: "Bearer wrong-key" },
    });
    assert.equal(wrongAuth.status, 401, "wrong API key must be rejected");
    const lowerBearer = await fetch(`http://127.0.0.1:${apiPort}/v1/models`, {
      headers: { authorization: `bearer ${API_KEY}` },
    });
    assert.equal(lowerBearer.status, 200, "Bearer scheme must be case-insensitive");
    const preflight = await fetch(`http://127.0.0.1:${apiPort}/v1/chat/completions`, {
      method: "OPTIONS",
      headers: { origin: "http://example.test", "access-control-request-headers": "authorization, content-type" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "http://example.test");
    const modelGet = await fetch(`http://127.0.0.1:${apiPort}/v1/models/big-pickle`, { headers: authHeaders });
    assert.equal(modelGet.status, 200);
    const modelGetJson = await modelGet.json();
    assert.equal(modelGetJson.id, "big-pickle");
    assert.equal(modelGetJson.object, "model");
    const health = await fetch(`http://127.0.0.1:${apiPort}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "ok");
    const badJson = await fetch(`http://127.0.0.1:${apiPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: "{not json",
    });
    assert.equal(badJson.status, 400, "invalid JSON must be 400");
    const arrayBody = await fetch(`http://127.0.0.1:${apiPort}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: "[]",
    });
    assert.equal(arrayBody.status, 400, "non-object JSON must be 400");
    const missingRoute = await fetch(`http://127.0.0.1:${apiPort}/v1/does-not-exist`, { headers: authHeaders });
    assert.equal(missingRoute.status, 404);

    // Anthropic non-quota error passthrough; quota-regex false positive must not rotate.
    resetRouterQuota();
    router.queueLength = 1;
    upstream.mode = "error400";
    const rotBeforeAnthErr = router.rotations;
    const anthErr = await postJson(
      apiPort,
      "/v1/messages",
      { model: "claude-sonnet-4-5", max_tokens: 8, messages: [{ role: "user", content: "err" }] },
      authHeaders,
    );
    assert.equal(anthErr.res.status, 400);
    assert.equal(anthErr.json.type, "error");
    assert.equal(anthErr.json.error.type, "invalid_request_error");
    assert.equal(anthErr.json.error.message, "bad request from mock");
    assert.equal(router.rotations, rotBeforeAnthErr, "Anthropic 400 must not rotate");
    upstream.mode = "error400limit";
    const rotBeforeLimit = router.rotations;
    const limitErr = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "context" }] },
      authHeaders,
    );
    assert.equal(limitErr.res.status, 400);
    assert.equal(limitErr.json.error.message, "maximum context length limit reached");
    assert.equal(router.rotations, rotBeforeLimit, "context-length 400 must not be treated as quota");
    upstream.mode = "ok";

    // Runtime router port following: /status moves to the second front proxy.
    resetRouterQuota();
    router.queueLength = 1;
    const secondBefore = frontStats.second;
    router.statusProxyPort = front2Port;
    const moved = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "port follow" }] },
      authHeaders,
    );
    assert.equal(moved.res.status, 200, `port-follow request failed: ${moved.text}\n${logs}`);
    assert.ok(frontStats.second > secondBefore, "API did not follow proxyPort reported by /status");
    router.statusProxyPort = null;

    // Client disconnect during a streaming response closes the upstream connection.
    upstream.abortedStreams = 0;
    const streamAc = new AbortController();
    const streamRes = await fetch(`http://127.0.0.1:${apiPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-free", stream: true, messages: [{ role: "user", content: "__hang__" }] }),
      signal: streamAc.signal,
    });
    assert.equal(streamRes.status, 200);
    const reader = streamRes.body.getReader();
    const first = await reader.read();
    assert.ok(first.value && first.value.length > 0, "expected first streamed chunk");
    streamAc.abort();
    try {
      await reader.cancel();
    } catch {}
    await waitUntil(() => upstream.abortedStreams > 0, 3_000, "upstream stream close on client abort");

    console.log("smoke-api ok");
  } catch (e) {
    console.error(e?.stack || e);
    console.error("--- api logs ---\n" + logs);
    process.exitCode = 1;
  } finally {
    try {
      child.kill();
    } catch {}
    await sleep(300);
    try {
      frontServer.close();
      frontServer2.close();
      controlServer.close();
      upstreamServer.close();
      for (const srv of [frontServer, frontServer2, controlServer, upstreamServer]) {
        try {
          srv.closeAllConnections?.();
        } catch {}
      }
    } catch {}
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

main();
