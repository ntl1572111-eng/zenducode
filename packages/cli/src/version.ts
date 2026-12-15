import { Option, Schema } from "effect"

declare const OPENCODE_VERSION: string
declare const OPENCODE_CHANNEL: string
declare const OPENCODE_ARTIFACT: string
declare const OPENCODE_RELEASE_HIGHLIGHTS: string
// The version the network side of the build reports. A build can carry a display
// version while announcing one that upstream endpoints still accept.
declare const OPENCODE_COMPAT_VERSION: string

const version = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"
const compat = typeof OPENCODE_COMPAT_VERSION === "string" ? OPENCODE_COMPAT_VERSION : version
const channel = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "local"
const artifact = typeof OPENCODE_ARTIFACT === "string" ? OPENCODE_ARTIFACT : "cli"
// Stable release builds embed the release notes' Highlights; every other build has none.
const highlights =
  typeof OPENCODE_RELEASE_HIGHLIGHTS === "string"
    ? Option.getOrElse(
        Schema.decodeUnknownOption(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ title: Schema.String, body: Schema.String }))),
        )(OPENCODE_RELEASE_HIGHLIGHTS),
        () => [],
      )
    : []

export {
  version as OPENCODE_VERSION,
  compat as OPENCODE_COMPAT_VERSION,
  channel as OPENCODE_CHANNEL,
  artifact as OPENCODE_ARTIFACT,
  highlights as OPENCODE_HIGHLIGHTS,
}
export const OPENCODE_LOCAL = channel === "local"
// ZenduCode ships its own engine and updates through install.sh; the upstream release feed is
// never used, so the update check returns nothing and no update prompt appears.
export const OPENCODE_UPDATES_DISABLED = true
