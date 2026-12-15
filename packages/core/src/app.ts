export * as App from "./app.js"

import { Context, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

export interface Info {
  readonly name: string
  readonly version: string
  readonly channel: string
}

export class Service extends Context.Service<Service, Info>()("@opencode/App") {}

export function make(input: Partial<Info> = {}): Info {
  return {
    name: input.name ?? "opencode",
    version: input.version ?? "unknown",
    channel: input.channel ?? "unknown",
  }
}

// Older builds can carry a display version while declaring the compatibility version
// their upstream endpoints still accept. The build supplies it, so an unset define falls
// back to the version this process was built with.
declare const OPENCODE_COMPAT_VERSION: string
const compatVersion = (version: string) =>
  typeof OPENCODE_COMPAT_VERSION === "string" ? OPENCODE_COMPAT_VERSION : version

export function useragent(app: Info) {
  return `opencode/${app.channel}/${compatVersion(app.version)}/${app.name}`
}

export const layer = (input?: Partial<Info>) => Layer.succeed(Service, make(input))

export const configured = (input?: Partial<Info>) =>
  makeGlobalNode({ service: Service, layer: layer(input), deps: [] })

export const node = configured()
