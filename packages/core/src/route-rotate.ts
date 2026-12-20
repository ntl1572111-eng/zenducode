export * as RouteRotate from "./route-rotate.js"

import type { AIError } from "@opencode/ai/effect"
import { Clock, Effect } from "effect"
import { spawn } from "node:child_process"

/**
 * ZenduCode route rotation. A call that runs out of free usage is answered by moving the process
 * to a fresh egress address and continuing the same call, instead of surfacing the failure and
 * stopping the work.
 *
 * The host command below owns the WARP mechanics: it rotates the key, waits for the proxy's exit
 * address to change, and records the new route. This module only runs it, shares one rotation
 * between concurrent callers, and keeps a short cooldown so a burst of failures does not rotate
 * the route once per caller.
 */
// Read the route command at call time: the embedded executable sets these right before the
// engine starts, which is after this module is first imported.
const routeCommand = () => process.env.ZENDU_ROUTE_CMD ?? "/usr/local/bin/zenducode"
// Windows has no shell wrapper in the spawn path: run the helper script with this same Node
// binary instead, so paths with spaces and the .cmd indirection never matter.
const routeScript = () => process.env.ZENDU_ROUTE_SCRIPT ?? ""
const routeArgs = () => (process.env.ZENDU_ROUTE_ARGS ?? "route --quiet").split(/\s+/).filter(Boolean)
const TIMEOUT_MS = Number(process.env.ZENDU_ROUTE_TIMEOUT_MS ?? 600_000)
const COOLDOWN_MS = Number(process.env.ZENDU_ROUTE_COOLDOWN_MS ?? 1_000)
// Parallel callers that arrive while a rotation runs share it through `inflight`. This gap only
// spaces out separate attempts after one failed.
const ATTEMPT_GAP_MS = 500

/** How many rotations one model call may spend before the failure is returned. */
export const ROTATIONS_PER_CALL = 100

const QUOTA_TEXT =
  /free usage|usage limit|quota (exceeded|reached|exhausted)|limit reached|insufficient (quota|credits|balance)|out of credits|too many requests/i

const messageOf = (error: AIError) => {
  const reason = error.reason
  return "message" in reason && typeof reason.message === "string" ? reason.message : ""
}

/** Whether the failure says this egress address has no usage left, so retrying it cannot help. */
export const isQuota = (error: AIError) => {
  const reason = error.reason
  if (reason._tag === "QuotaExceeded") return true
  if (reason.http?.status === 402) return true
  if (reason._tag !== "RateLimit" && reason._tag !== "Provider" && reason._tag !== "InvalidRequest") return false
  return QUOTA_TEXT.test(`${messageOf(error)} ${reason.http?.status ?? ""}`)
}

let lastOkAt = 0
let lastAttemptAt = 0
let inflight: Promise<boolean> | undefined

const run = () =>
  new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const script = routeScript()
    const args = routeArgs()
    const child = spawn(script ? process.execPath : routeCommand(), script ? [script, ...args] : args, {
      stdio: "ignore",
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      finish(false)
    }, TIMEOUT_MS)
    child.on("error", () => finish(false))
    child.on("close", (code) => finish(code === 0))
  })

/**
 * Rotate the egress address once and report whether the route usable now is a fresh one.
 * Concurrent callers share the in-flight rotation, and one that just completed is reused instead
 * of piling another rotation on top of it.
 */
export const rotate = () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (inflight) return yield* Effect.promise(() => inflight!)
    // A rotation that just succeeded left a fresh route; a second one would only spend a key.
    if (now - lastOkAt < COOLDOWN_MS) return true
    // A failed attempt is retried, but not in a tight loop from parallel callers.
    if (now - lastAttemptAt < ATTEMPT_GAP_MS) return false
    lastAttemptAt = now
    const task = run()
    inflight = task
    const ok = yield* Effect.promise(() => task)
    inflight = undefined
    if (ok) lastOkAt = now
    return ok
  })
