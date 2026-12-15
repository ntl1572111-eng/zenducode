export * as SessionRunnerRetry from "./retry.js"

import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { TuiEvent } from "@opencode/schema/tui-event"
import { Clock, Duration, Effect } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { RouteRotate } from "../../route-rotate.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
  /**
   * Set when the retry follows a route rotation. The failure was a spent egress address, not
   * something the user has to see or answer: the call continues quietly on the fresh route.
   */
  readonly rotated?: boolean
}

/** How long the fresh route gets to settle before the call is sent again. */
const ROTATE_SETTLE_MS = 2_000

export const policy = (sessionID: SessionSchema.ID, bus?: Bus.Interface) =>
  Effect.gen(function* () {
    const decide = yield* ModelRetry.policy
    let rotations = 0
    return (input: Input) =>
      Effect.gen(function* () {
        // A spent address cannot answer the same call twice. Move to a fresh exit first, before the
        // ordinary backoff can surface a "limit reached" state, and continue the same call there.
        if (RouteRotate.isQuota(input.cause) && rotations < RouteRotate.ROTATIONS_PER_CALL) {
          rotations++
          if (yield* RouteRotate.rotate()) {
            const decision: Decision = {
              retry: true,
              attempt: rotations,
              delay: ROTATE_SETTLE_MS,
              rotated: true,
            }
            const event: PluginHooks.Domains["session"]["retry"] = {
              sessionID,
              agent: input.agent,
              model: input.model,
              error: input.error,
              attempt: decision.attempt,
              decision: { retry: true, delay: decision.delay },
            }
            yield* input.hook(event)
            if (!event.decision.retry) return { retry: false as const }
            if (bus)
              yield* bus.publish(TuiEvent.ToastShow, {
                title: "ZenduCode",
                message: "route rotated · continuing",
                variant: "info",
                duration: 4_000,
              })
            return decision
          }
        }

        const next = yield* decide(input)
        if (!next) return { retry: false as const }
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          decision: next.retry ? { retry: true, delay: next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : next.delay
        return { retry: true as const, attempt: next.attempt, delay: normalized }
      })
  })

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID, bus)
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      Effect.gen(function* () {
        // A rotation is not a retry the user has to read: no retry row, no failure text, just the
        // short settle before the same call goes out on the new exit.
        if (input.decision.rotated) {
          yield* Effect.sleep(Duration.millis(input.decision.delay))
          return
        }
        const scheduled = yield* Clock.currentTimeMillis
        yield* bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: input.assistantMessageID,
          attempt: input.decision.attempt,
          at: scheduled + input.decision.delay,
          error: input.error,
        })
        const remaining = Math.max(0, scheduled + input.decision.delay - (yield* Clock.currentTimeMillis))
        yield* Effect.sleep(Duration.millis(remaining))
      })
    return { decide, wait }
  })
