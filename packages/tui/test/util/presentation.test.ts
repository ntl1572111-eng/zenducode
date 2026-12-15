import { expect, test } from "bun:test"
import { epilogue } from "../../src/util/presentation"

const rows = (text: string | undefined) =>
  Bun.stripANSI(text ?? "")
    .split("\n")
    .filter((line) => line.trim() && !/[▀▄█]/.test(line))

test("prints nothing without a session or update", () => {
  expect(epilogue({})).toBeUndefined()
})

test("formats session continuation summary", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" } }))).toEqual([
    "  Session   A session",
    "  Continue  opencode -s ses_123",
  ])
})

test("resume hint follows OPENCODE_RESUME_COMMAND", () => {
  const previous = process.env.OPENCODE_RESUME_COMMAND
  process.env.OPENCODE_RESUME_COMMAND = "zenducode"
  try {
    expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" } }))).toEqual([
      "  Session   A session",
      "  Continue  zenducode -s ses_123",
    ])
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_RESUME_COMMAND
    else process.env.OPENCODE_RESUME_COMMAND = previous
  }
})

test("tells the user to start OpenCode again after an update", () => {
  expect(rows(epilogue({ updatedVersion: "2.0.0" }))).toEqual(["  Run opencode to use 2.0.0"])
})

test("keeps the session continuation after an update", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" }, updatedVersion: "2.0.0" }))).toEqual([
    "  Run opencode to use 2.0.0",
    "  Session   A session",
    "  Continue  opencode -s ses_123",
  ])
})
