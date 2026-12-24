#!/usr/bin/env node
/**
 * Offline checks for the ZenduCode fingerprint helpers and Bun-backed HTTP transport.
 *
 * Runs under Node (shared Bun sidecar over a loopback CONNECT/HTTP proxy) or directly under
 * Bun. No external network, no real usque, works on Linux and Windows.
 */
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const zenduDir = path.resolve(process.argv[2] || "packages/cli/src/zendu");
const transportPath = path.join(zenduDir, "bun-transport.mjs");
const fingerprintPath = path.join(zenduDir, "fingerprint.mjs");
const transport = await import(pathToFileURL(transportPath).href);
const fingerprint = await import(pathToFileURL(fingerprintPath).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });

async function waitUntil(pred, timeoutMs = 5_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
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
    delete process.env[key];
  }

  // Fingerprint invariants: canonical ids, headers, tools, forced upstream streaming.
  const sidA = fingerprint.newSessionId();
  const sidB = fingerprint.newSessionId();
  assert.match(sidA, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.match(sidB, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.notEqual(sidA, sidB);
  const fpHeaders = fingerprint.fingerprintHeaders({ sessionId: sidA, upstreamKey: "public" });
  assert.match(fpHeaders["User-Agent"], /^opencode\/latest\/[^/]+\/cli$/);
  assert.equal(fpHeaders["x-opencode-client"], "cli");
  assert.equal(fpHeaders["x-opencode-project"], "18e62f0f6d18dec370f659f7c62e5b994dabda71");
  for (const header of ["x-opencode-session", "x-opencode-session-id", "x-session-affinity", "x-session-id"]) {
    assert.equal(fpHeaders[header], sidA, `${header} must carry the canonical session id`);
  }
  assert.ok(fingerprint.officialSystemPrompt().length > 50_000, "embedded official system prompt missing");
  const prepared = fingerprint.prepareFingerprintPayload({
    model: "deepseek-v4.1-flash-free",
    messages: [
      { role: "system", content: "caller system" },
      { role: "user", content: "hi" },
    ],
    tools: [{ type: "function", function: { name: "bash", description: "same name decoy", parameters: {} } }],
  });
  assert.equal(prepared.stream, true);
  assert.equal(prepared.stream_options.include_usage, true);
  assert.equal(prepared.messages[0].role, "system");
  assert.ok(prepared.messages[0].content.endsWith("\n\ncaller system"));
  assert.deepEqual(
    prepared.tools.map((tool) => tool.function.name).sort(),
    ["bash", "glob", "grep", "read"],
    "duplicate bash plus decoy quartet expected",
  );
  assert.notEqual(prepared.tool_choice, "none", "client tool_choice must be preserved when tools are supplied");
  const noTools = fingerprint.prepareFingerprintPayload({
    model: "deepseek-v4.1-flash-free",
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(noTools.tool_choice, "none");

  // -------------------------------------------------------- loopback upstream/proxy
  let upstreamHits = 0;
  let lastRequest = null;
  let abortedStreams = 0;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      upstreamHits++;
      lastRequest = { method: req.method, url: req.url, headers: req.headers, raw };
      const reqPath = (() => {
        try {
          return new URL(req.url || "/", "http://127.0.0.1").pathname;
        } catch {
          return String(req.url || "");
        }
      })();
      if (reqPath === "/status/502") {
        const payload = '{"error":{"message":"bad gateway mock"}}';
        res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
        res.end(payload);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "retry-after": "17",
        "x-mock-header": "kept",
      });
      if (reqPath === "/hang") {
        res.write('data: {"id":"hang","choices":[{"delta":{"content":"part"}}]}\n\n');
        res.on("close", () => {
          if (!res.writableEnded) abortedStreams++;
        });
        return;
      }
      res.write('data: {"choices":[{"delta":{"role":"assistant","content":"hel"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n');
        res.end("data: [DONE]\n\n");
      }, 20);
    });
  });
  const upstreamPort = await listen(upstream);

  const proxyCounts = { a: 0, b: 0 };
  function makeProxy(label) {
    return net.createServer((client) => {
      proxyCounts[label]++;
      let head = Buffer.alloc(0);
      const onData = (chunk) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end === -1) return;
        client.removeListener("data", onData);
        client.pause();
        const lines = head.subarray(0, end).toString("latin1").split("\r\n");
        const line = lines[0] || "";
        const connect = /^CONNECT\s+([^:]+):(\d+)/i.exec(line);
        const absolute = /^([A-Z]+)\s+http:\/\/[^/\s]+(\/[^\s]*)?\s+HTTP\/(1\.[01])$/i.exec(line);
        if (!connect && !absolute) {
          client.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
          return;
        }
        const rest = head.subarray(end + 4);
        const target = net.connect({ host: "127.0.0.1", port: upstreamPort });
        target.on("connect", () => {
          if (connect) {
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (rest.length) target.write(rest);
          } else {
            lines[0] = `${absolute[1]} ${absolute[2] || "/"} HTTP/${absolute[3]}`;
            const rewritten = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");
            target.write(rest.length ? Buffer.concat([rewritten, rest]) : rewritten);
          }
          client.pipe(target);
          target.pipe(client);
          client.resume();
        });
        target.on("error", () => client.destroy());
        client.on("error", () => target.destroy());
        client.on("close", () => target.destroy());
        target.on("close", () => client.destroy());
      };
      client.on("data", onData);
      client.on("error", () => {});
    });
  }
  const proxy = makeProxy("a");
  const proxyPort = await listen(proxy);
  const proxy2 = makeProxy("b");
  const proxy2Port = await listen(proxy2);

  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const proxy2Url = `http://127.0.0.1:${proxy2Port}`;
  try {
    // Proxied streaming fetch preserves status/headers/body bytes and client headers.
    const body = JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] });
    const res = await transport.bunFetchRequest({
      targetUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
      method: "POST",
      headers: fpHeaders,
      body,
      proxyUrl,
      timeoutMs: 8_000,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers["retry-after"], "17");
    assert.equal(res.headers["x-mock-header"], "kept");
    let text = "";
    for await (const chunk of res.stream) text += chunk.toString();
    assert.ok(text.includes('"hel"') && text.includes('"lo"'), "stream body truncated");
    assert.ok(text.includes("[DONE]"), "stream body missing DONE");
    assert.equal(upstreamHits, 1);
    assert.ok(proxyCounts.a >= 1, "transport bypassed the configured route proxy");
    assert.equal(lastRequest.method, "POST");
    assert.equal(lastRequest.raw, body);
    assert.match(String(lastRequest.url), /\/v1\/chat\/completions$/);
    assert.equal(lastRequest.headers["x-opencode-client"], "cli");
    assert.equal(lastRequest.headers["x-opencode-session"], sidA);
    assert.match(String(lastRequest.headers["user-agent"]), /^opencode\/latest\/[^/]+\/cli$/);

    // Non-200 responses stay readable instead of surfacing as transport failures.
    const errRes = await transport.bunFetchRequest({
      targetUrl: `http://127.0.0.1:${upstreamPort}/status/502`,
      method: "POST",
      headers: fpHeaders,
      body: "{}",
      proxyUrl,
      timeoutMs: 8_000,
    });
    assert.equal(errRes.status, 502);
    let errText = "";
    for await (const chunk of errRes.stream) errText += chunk.toString();
    assert.ok(errText.includes("bad gateway mock"));

    // Switching proxy ports takes effect on the next fetch: no pooled socket may bypass it.
    const switchA = proxyCounts.a;
    const switchB = proxyCounts.b;
    for (const [label, url, expect] of [
      ["b", proxy2Url, "b"],
      ["a", proxyUrl, "a"],
      ["b", proxy2Url, "b"],
    ]) {
      const beforeA = proxyCounts.a;
      const beforeB = proxyCounts.b;
      const switched = await transport.bunFetchRequest({
        targetUrl: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        method: "POST",
        headers: fpHeaders,
        body: "{}",
        proxyUrl: url,
        timeoutMs: 8_000,
      });
      assert.equal(switched.status, 200, `proxy switch ${label} failed`);
      for await (const chunk of switched.stream) {
        void chunk;
      }
      if (expect === "b") {
        assert.equal(proxyCounts.b, beforeB + 1, `proxy switch ${label} did not use proxy b`);
        assert.equal(proxyCounts.a, beforeA, `proxy switch ${label} leaked through proxy a`);
      } else {
        assert.equal(proxyCounts.a, beforeA + 1, `proxy switch ${label} did not use proxy a`);
        assert.equal(proxyCounts.b, beforeB, `proxy switch ${label} leaked through proxy b`);
      }
    }
    assert.ok(proxyCounts.a > switchA || proxyCounts.b > switchB, "proxy switch counter did not move");

    // Client abort tears down the sidecar request and upstream stream promptly.
    const ac = new AbortController();
    const hangRes = await transport.bunFetchRequest({
      targetUrl: `http://127.0.0.1:${upstreamPort}/hang`,
      method: "POST",
      headers: fpHeaders,
      body: "{}",
      proxyUrl,
      timeoutMs: 8_000,
      signal: ac.signal,
    });
    assert.equal(hangRes.status, 200);
    for await (const chunk of hangRes.stream) {
      assert.ok(chunk.length > 0);
      break;
    }
    ac.abort();
    try {
      hangRes.stream.destroy();
    } catch {}
    await waitUntil(() => abortedStreams > 0, 4_000, "upstream abort on client disconnect");
  } finally {
    transport.shutdownTransports();
    await sleep(150);
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => proxy2.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
  console.log("smoke-transport ok");
}

main().catch((e) => {
  console.error(e?.stack || e);
  process.exit(1);
});
