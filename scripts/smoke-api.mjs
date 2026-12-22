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
  failNext: 0,
  retryAfter: 0,
  mode: "ok",
};
const upstreamServer = http.createServer((req, res) => {
  if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    upstream.requests++;
    upstream.auth.push(String(req.headers.authorization || ""));
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {}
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
    if (upstream.mode === "error400") {
      const payload = JSON.stringify({ error: { message: "bad request from mock", type: "invalid_request_error" } });
      res.writeHead(400, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    const wantsTool = raw.includes("__tool__");
    if (body.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const chunks = wantsTool
        ? [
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
          ]
        : [
            { id: "chatcmpl-mock", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "hel" } }] },
            { id: "chatcmpl-mock", model: body.model, choices: [{ index: 0, delta: { content: "lo" } }] },
            {
              id: "chatcmpl-mock",
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
            },
          ];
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
  queueLength: 1,
  quota: { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" },
  quotaReports: 0,
};
const controlServer = http.createServer((req, res) => {
  const send = (status, obj) => {
    const data = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) });
    res.end(data);
  };
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/status") {
    const q = router.quota;
    return send(200, {
      ready: true,
      ip: router.ip,
      proxyPort: router.frontPort,
      controlPort: router.controlPort,
      rotations: router.rotations,
      standby: router.queueLength > 0,
      queue: Array.from({ length: router.queueLength }, (_, i) => ({ slot: i, ip: `203.0.113.${10 + i}` })),
      queueLength: router.queueLength,
      targetQueue: 4,
      quota: {
        ...q,
        fresh: q.until > Date.now(),
        dry: q.alive === false,
        retryAt: q.until ? new Date(q.until).toISOString() : null,
      },
      updatedAt: Date.now(),
    });
  }
  if (req.method === "POST" && url.pathname === "/rotate") {
    req.resume();
    router.rotations++;
    router.ip = `203.0.113.${10 + (router.rotations % 200)}`;
    return send(200, { ok: true, ip: router.ip, rotations: router.rotations, queue: router.queueLength });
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
const frontServer = net.createServer((client) => {
  client.on("error", () => {});
  let head = Buffer.alloc(0);
  const onData = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const idx = head.indexOf("\r\n\r\n");
    if (idx === -1) return;
    client.removeListener("data", onData);
    const line = head.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
    const m = /^CONNECT\s+([^:]+):(\d+)/i.exec(line);
    if (!m) {
      client.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
      return;
    }
    let host = m[1];
    let port = Number(m[2]);
    // The real usque exit forwards anywhere; the mock forwards the HTTP upstream port to itself.
    if (host === "127.0.0.1" && port === upstreamPort) {
      host = "127.0.0.1";
      port = upstreamPort;
    } else {
      host = "127.0.0.1";
      port = upstreamPort;
    }
    const backend = net.connect({ host, port }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const rest = head.subarray(idx + 4);
      if (rest.length) backend.write(rest);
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

async function main() {
  upstreamPort = await listen(upstreamServer);
  router.frontPort = await listen(frontServer);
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
  const child = spawn(
    isScript ? process.execPath : exe,
    isScript ? [exe, ...apiArgs] : apiArgs,
    {
      env: {
        ...process.env,
        ZENDUCODE_ENV: envFile,
        ZENDU_STATE_DIR: path.join(tmp, "state"),
        ZENDU_ROUTE_BACKEND: "rootless",
        ZENDU_WARP_PORT: String(router.frontPort),
        ZENDU_CONTROL_PORT: String(router.controlPort),
        ZENDU_API_LOG: "1",
        ...(isScript ? { ZENDU_EMBEDDED: "0" } : {}),
      },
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
    assert.equal(chat.json.choices[0].message.content, "hello from mock");
    assert.equal(chat.json.model, "deepseek/deepseek-v4.1-flash-1214");
    assert.ok(router.rotations > rotationsBefore, "quota 429 must rotate route");
    assert.equal(upstream.models.at(-1), "deepseek-v4.1-flash-free", "wire model must be pinned");
    assert.ok(router.quotaReports >= 2, "API must report dry and alive quota state to router");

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
    assert.equal(msg.json.content[0].text, "hello from mock");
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

    // Long-ish dry wait with no standby: request is held, not failed, then succeeds.
    upstream.failNext = 1;
    upstream.retryAfter = 2;
    router.queueLength = 0;
    router.quota = { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" };
    const started = Date.now();
    const held = await postJson(
      apiPort,
      "/v1/chat/completions",
      { model: "deepseek-v4.1-flash-free", messages: [{ role: "user", content: "hold me" }] },
      authHeaders,
    );
    const heldMs = Date.now() - started;
    assert.equal(held.res.status, 200, `dry-wait request failed: ${held.text}\n${logs}`);
    assert.equal(held.json.choices[0].message.content, "hello from mock");
    assert.ok(heldMs >= 2_000, `dry-wait request returned too early (${heldMs}ms)`);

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
      controlServer.close();
      upstreamServer.close();
    } catch {}
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

main();
