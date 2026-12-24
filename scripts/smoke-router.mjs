#!/usr/bin/env node
/**
 * Offline checks for the rootless router's quota/probe state machine.
 *
 *   node scripts/smoke-router.mjs [packages/cli/src/zendu/helper.mjs]
 *
 * Uses only loopback servers; no usque, no network, no root.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const helperPath = path.resolve(process.argv[2] || "packages/cli/src/zendu/helper.mjs");
if (!fs.existsSync(helperPath)) {
  console.error(`missing helper module: ${helperPath}`);
  process.exit(1);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zenducode-router-smoke-"));
  let mode = { status: 200, headers: {}, body: '{"choices":[{"message":{"content":"ok"}}]}' };
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      upstreamHits++;
      res.writeHead(mode.status, { "content-type": "application/json", ...mode.headers });
      res.end(mode.body);
    });
  });
  const upstreamPort = await listen(upstream);

  const proxy = net.createServer((client) => {
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      client.removeListener("data", onData);
      const target = net.connect({ host: "127.0.0.1", port: upstreamPort });
      target.on("error", () => client.destroy());
      client.on("error", () => target.destroy());
      target.on("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = head.subarray(end + 4);
        if (rest.length) target.write(rest);
        client.pipe(target);
        target.pipe(client);
      });
    };
    client.on("data", onData);
    client.on("error", () => {});
  });
  const proxyPort = await listen(proxy);

  const envFile = path.join(tmp, "empty.env");
  fs.writeFileSync(envFile, "");
  process.env.ZENDUCODE_ENV = envFile;
  process.env.ZENDU_STATE_DIR = tmp;
  process.env.ZENDU_PROBE_URL = `http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
  process.env.ZENDU_MODEL = "opencode/deepseek-v4.1-flash-free";

  const mod = await import(pathToFileURL(helperPath).href);
  const t = mod.__routerTest;
  assert.ok(t, "helper test hooks missing");

  // Retry-After seconds and HTTP-date forms.
  assert.equal(t.parseRetryAfterValue("120"), 120);
  assert.ok(Math.abs(t.parseRetryAfterValue(new Date(Date.now() + 60_000).toUTCString()) - 60) <= 1);
  assert.equal(t.parseRetryAfterValue("garbage"), 0);

  // Registration throttling classifier covers the real usque/Cloudflare 1015 messages.
  assert.equal(t.isRegisterThrottle("usque register failed (1): error code: 1015"), true);
  assert.equal(t.isRegisterThrottle("invalid character 'e' looking for beginning of value"), true);
  assert.equal(t.isRegisterThrottle("HTTP/2 429 Too Many Requests"), true);
  assert.equal(t.isRegisterThrottle("network is unreachable"), false);

  const makeCtx = () => ({
    active: null,
    queue: [],
    retiring: [],
    nodes: new Map(),
    pending: new Set(),
    cleanWaiters: [],
    frontWaiters: [],
    frontPort: 40000,
    rotations: 0,
    rotating: null,
    lastError: null,
    probeCooldownUntil: 0,
    dryStreak: 0,
    registerBackoffMs: 0,
    registerCooldownUntil: 0,
    lastRateLimitAt: 0,
    // Keep reconcileQueue from launching real provisioning in this unit test.
    stopping: true,
    quota: { alive: null, retryAfter: 0, until: 0, checkedAt: 0, model: null, source: null, status: 0, message: "" },
  });

  // An API-reported 429 updates displayed quota but must not pause queue provisioning or
  // poison the pool dry streak.
  const ctx = makeCtx();
  const before = Date.now();
  t.updateRouterQuota(ctx, { alive: false, retryAfter: 3600, status: 429, model: "m" }, { source: "api" });
  assert.equal(ctx.quota.alive, false);
  assert.equal(ctx.dryStreak, 0);
  assert.equal(ctx.probeCooldownUntil, 0);
  assert.ok(ctx.quota.until > before + 3_000_000, "API quota window should be recorded");

  // Probe-derived dry results drive pool-dry backoff, bounded by recheck/streak limits.
  t.updateRouterQuota(ctx, { alive: false, retryAfter: 3600, status: 429, model: "m" }, { source: "queue-probe" });
  assert.equal(ctx.dryStreak, 1);
  assert.ok(ctx.probeCooldownUntil > Date.now());
  assert.ok(ctx.probeCooldownUntil <= Date.now() + 31_000);
  const poolUntil = ctx.probeCooldownUntil;
  t.updateRouterQuota(ctx, { alive: false, retryAfter: 3600, status: 429, model: "m" }, { source: "api" });
  assert.equal(ctx.dryStreak, 1, "API report must not bump the probe dry streak");
  assert.equal(ctx.probeCooldownUntil, poolUntil, "API report must not move pool cooldown");
  ctx.probeCooldownUntil = 0;
  for (let i = 0; i < 3; i++) {
    t.updateRouterQuota(ctx, { alive: false, retryAfter: 3600, status: 429, model: "m" }, { source: "queue-probe" });
    ctx.probeCooldownUntil = 0;
  }
  t.updateRouterQuota(ctx, { alive: false, retryAfter: 3600, status: 429, model: "m" }, { source: "queue-probe" });
  assert.ok(ctx.dryStreak >= 3);
  assert.ok(ctx.probeCooldownUntil <= Date.now() + 121_000);
  // An inconclusive CLI/API probe must keep the known dry window and pool cooldown intact.
  t.updateRouterQuota(ctx, { alive: false, retryAfter: 3600, status: 429, model: "m" }, { source: "queue-probe" });
  const dryUntil = ctx.quota.until;
  const dryRetryAfter = ctx.quota.retryAfter;
  const dryCooldown = ctx.probeCooldownUntil;
  const dryStreak = ctx.dryStreak;
  t.updateRouterQuota(ctx, { alive: null, status: 0, message: "timeout" }, { source: "cli" });
  assert.equal(ctx.quota.alive, false, "inconclusive report must not clear known dry quota");
  assert.equal(ctx.quota.retryAfter, dryRetryAfter);
  assert.equal(ctx.quota.until, dryUntil);
  assert.equal(ctx.probeCooldownUntil, dryCooldown);
  assert.equal(ctx.dryStreak, dryStreak);
  t.updateRouterQuota(ctx, { alive: null, status: 0, message: "timeout" }, { source: "queue-probe" });
  assert.equal(ctx.quota.alive, false, "inconclusive probe must not clear known dry quota");
  t.updateRouterQuota(ctx, { alive: true, status: 200, model: "m" }, { source: "queue-probe" });
  assert.equal(ctx.quota.alive, true);
  assert.equal(ctx.dryStreak, 0);
  assert.equal(ctx.probeCooldownUntil, 0);

  // Standby freshness is per-exit and time-bounded; adopted/unverified queue entries are stale.
  assert.equal(t.nodeVerifiedFresh({ verifiedAt: 0 }), false);
  assert.equal(t.nodeVerifiedFresh({ verifiedAt: Date.now() }), true);
  assert.equal(t.nodeVerifiedFresh({ verifiedAt: Date.now() - 600_000 }), false);

  // A long-idle standby stays usable while its tunnel health check is passing, even after its
  // quota verification is old; activation re-probes quota instead of re-probing every TTL.
  const liveNode = (extra = {}) => ({
    slot: 0,
    port: proxyPort,
    ip: "198.51.100.7",
    proc: { exitCode: null },
    exitedFlag: false,
    killed: false,
    verifiedAt: Date.now() - 600_000,
    healthOk: true,
    healthAt: Date.now(),
    ...extra,
  });
  assert.equal(t.nodeUsable(liveNode()), true);
  assert.equal(t.nodeUsable(liveNode({ healthOk: undefined })), false);
  assert.equal(t.nodeUsable(liveNode({ verifiedAt: 0 })), false);
  assert.equal(t.nodeUsable(liveNode({ killed: true })), false);
  assert.equal(t.traceMatchesNode({ ip: "198.51.100.7", warp: "on" }, liveNode()), true);
  assert.equal(t.traceMatchesNode({ ip: "198.51.100.8", warp: "on" }, liveNode()), false);
  assert.equal(t.traceMatchesNode({ ip: "198.51.100.7", warp: "off" }, liveNode()), false);
  assert.equal(t.traceMatchesNode(null, liveNode()), false);

  // Fresh quota + healthy tunnel skips the upstream probe; long-idle entries re-verify quota
  // exactly when they are about to be activated.
  const qctx = makeCtx();
  qctx.spent = new Set();
  qctx.quota.alive = true;
  mode = { status: 200, headers: {}, body: '{"choices":[{"message":{"content":"ok"}}]}' };
  const freshNode = liveNode({ verifiedAt: Date.now(), healthOk: true });
  let hitsBefore = upstreamHits;
  assert.equal(await t.nodeStillClean(qctx, freshNode), true);
  assert.equal(upstreamHits, hitsBefore, "fresh clean standby should not spend an extra probe");
  const staleNode = liveNode({ verifiedAt: Date.now() - 600_000, healthOk: true });
  hitsBefore = upstreamHits;
  assert.equal(await t.nodeStillClean(qctx, staleNode), true);
  assert.equal(upstreamHits, hitsBefore + 1);
  assert.ok(Date.now() - staleNode.verifiedAt < 2_000, "activation probe must refresh verifiedAt");
  assert.equal(staleNode.healthOk, true);
  const unknownHealth = liveNode({ verifiedAt: Date.now(), healthOk: undefined });
  hitsBefore = upstreamHits;
  assert.equal(await t.nodeStillClean(qctx, unknownHealth), true);
  assert.equal(upstreamHits, hitsBefore + 1, "unknown tunnel health must be re-checked");
  mode = {
    status: 429,
    headers: { "retry-after": "900" },
    body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
  };
  qctx.quota.alive = true;
  qctx.probeCooldownUntil = 0;
  qctx.dryStreak = 0;
  const spentNode = liveNode({ ip: "198.51.100.99", verifiedAt: Date.now() - 600_000, healthOk: true });
  assert.equal(await t.nodeStillClean(qctx, spentNode), false);
  assert.equal(qctx.spent.has("198.51.100.99"), true);
  assert.equal(qctx.quota.alive, false);

  // Deadline-bound IP wait: an unreachable proxy with a short wait returns promptly.
  const started = Date.now();
  const ip = await t.waitIpChange(null, "http://127.0.0.1:9", 100);
  assert.equal(ip, null);
  assert.ok(Date.now() - started < 1_500, "waitIpChange overshot its deadline");

  // Probe parser: real 200/429/non-JSON responses through a CONNECT proxy.
  mode = { status: 200, headers: {}, body: '{"choices":[{"message":{"content":"ok"}}]}' };
  let r = await t.probeUpstreamDetailed(proxyPort, 5_000);
  assert.equal(r.alive, true, JSON.stringify(r));
  assert.equal(r.status, 200);

  mode = {
    status: 429,
    headers: { "retry-after": "1234" },
    body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}',
  };
  r = await t.probeUpstreamDetailed(proxyPort, 5_000);
  assert.equal(r.alive, false, JSON.stringify(r));
  assert.equal(r.status, 429);
  assert.equal(r.retryAfter, 1234);
  assert.match(r.message, /Free usage limit reached/);

  mode = {
    status: 429,
    headers: {},
    body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"limit"}}',
  };
  r = await t.probeUpstreamDetailed(proxyPort, 5_000);
  assert.equal(r.alive, false);
  assert.equal(r.retryAfter, 0);

  mode = { status: 500, headers: {}, body: "upstream exploded" };
  r = await t.probeUpstreamDetailed(proxyPort, 5_000);
  assert.equal(r.alive, null);
  assert.equal(r.status, 500);
  assert.match(r.message, /upstream exploded/);

  mode = { status: 200, headers: {}, body: "not json and no choices" };
  r = await t.probeUpstreamDetailed(proxyPort, 5_000);
  assert.equal(r.alive, null);

  await new Promise((resolve) => proxy.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("smoke-router ok");
}

main().catch((e) => {
  console.error(e?.stack || e);
  process.exit(1);
});
