import { expect, test } from "bun:test"
import { CODEX_SESSION_LINK_NOTE, sessionNote } from "../src/codex-bridge.js"

test("a thread with the session tools is told its OpenCode session and the tools' names", () => {
  const note = sessionNote("ses_chat", { session_spawn: "session_spawn", session_send: "session_send", execute: "execute" })!
  expect(note).toContain("OpenCode session ses_chat")
  expect(note).toContain("`opencode.session_spawn`")
  expect(note).toContain(CODEX_SESSION_LINK_NOTE)
})

test("no note without the session tools or a session", () => {
  expect(sessionNote("ses_chat", { execute: "execute" })).toBeUndefined()
  expect(sessionNote("ses_chat", undefined)).toBeUndefined()
  expect(sessionNote(undefined, { session_spawn: "session_spawn" })).toBeUndefined()
})
