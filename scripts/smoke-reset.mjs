#!/usr/bin/env node
/**
 * Checks that `zenducode reset --force` never waits behind a corrupt, dead or foreign reset
 * lock. Runs without root, without usque and without network.
 *
 *   node scripts/smoke-reset.mjs ./zenducode-linux-x64
 */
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
const isScript = /\.(mjs|js)$/i.test(exe);

function runReset(stateDir, lockText) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "reset.lock"), lockText);
  const envFile = path.join(stateDir, "empty.env");
  fs.writeFileSync(envFile, "");
  const args = ["reset", "--force", "--json"];
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(isScript ? process.execPath : exe, isScript ? [exe, ...args] : args, {
      env: {
        ...process.env,
        ZENDUCODE_ENV: envFile,
        ZENDU_STATE_DIR: stateDir,
        ZENDU_ROUTE_BACKEND: "warp-cli",
        ZENDU_PROXY: "http://127.0.0.1:9",
        ZENDU_WAIT_MS: "100",
        // Keep the test hermetic on developer machines that have warp-cli installed: the reset
        // must break the lock and reach the legacy rotate path without touching real WARP.
        PATH: "",
        ...(isScript ? { ZENDU_EMBEDDED: "0" } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("reset --force hung on lock"));
    }, 12_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - started });
    });
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zenducode-reset-smoke-"));
  try {
    const cases = [
      ["corrupt", "{corrupt"],
      ["dead-pid", JSON.stringify({ pid: 999_999, at: Date.now() })],
      ["foreign-pid", JSON.stringify({ pid: process.pid, at: Date.now() })],
      ["stale-age", JSON.stringify({ pid: process.pid, at: Date.now() - 60 * 60_000 })],
    ];
    for (const [name, lockText] of cases) {
      const dir = path.join(tmp, name);
      const r = await runReset(dir, lockText);
      assert.ok(r.out.includes('"step":"lock"'), `${name}: no lock step\n${r.out}`);
      assert.ok(
        !/waiting for it to finish|another reset (is|already)|already running/i.test(r.out),
        `${name}: reset waited on lock\n${r.out}`,
      );
      assert.ok(r.ms < 6_000, `${name}: lock break took ${r.ms}ms\n${r.out}`);
      assert.ok(!fs.existsSync(path.join(dir, "reset.lock")), `${name}: lock left behind`);
      const log = path.join(dir, "zenducode.log");
      assert.ok(!fs.existsSync(log) || !/waiting for it to finish/i.test(fs.readFileSync(log, "utf8")), `${name}: waited in log`);
    }
    console.log("smoke-reset ok");
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((e) => {
  console.error(e?.stack || e);
  process.exitCode = 1;
});
