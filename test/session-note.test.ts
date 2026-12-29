import { expect, test } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { CODEX_SESSION_LINK_NOTE, CodexBridge, sessionNote, timerNote } from "../src/codex-bridge.js"
import { ServerManager } from "../src/server-manager.js"
import { serverFixture } from "./server-fixture.js"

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

test("a thread with OpenCode's execute tool is told that timers are OpenCode's", () => {
  const note = timerNote("ses_chat", { execute: "execute" })!
  expect(note).toContain("`opencode.execute` tool with search({ query: \"automation\" })")
  expect(note).toContain("not the `automations` tools of Codex's own apps")
  expect(timerNote("ses_chat", { session_spawn: "session_spawn" })).toBeUndefined()
  expect(timerNote(undefined, { execute: "execute" })).toBeUndefined()
})

const tools: LanguageModelV3CallOptions["tools"] = ["execute", "session_spawn", "session_send"].map((name) => ({
  type: "function", name, inputSchema: { type: "object" },
}))
const options: LanguageModelV3CallOptions = {
  headers: { "x-opencode-session-id": "ses_chat", "x-opencode-user-message-id": "u1" },
  prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
  tools,
}

/** What a new thread, then a resumed one (a new bridge), were given as developer instructions. */
async function instructions(configRead?: unknown) {
  const fixture = await serverFixture({
    turns: [[{ complete: "completed" }], [{ complete: "completed" }]],
    ...(configRead ? { handlers: { "config/read": configRead } } : {}),
  })
  const settings = { cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_: unknown, model: string) => ({ model, fast: false, codeMode: true, mode: "auto" as const }) }
  const run = async (bridge: CodexBridge, id: string) => {
    const { stream } = await bridge.model(fixture.profile, "gpt-test").doStream({ ...options, headers: { ...options.headers, "x-opencode-user-message-id": id } })
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of stream) parts.push(part)
  }
  const first = new CodexBridge(fixture.manager, settings as any)
  try {
    await run(first, "u1")
    await first.dispose()
    const second = new CodexBridge(new ServerManager(fixture.serverOptions), settings as any)
    try {
      await run(second, "u2")
    } finally {
      await second.dispose()
    }
    const log = await fixture.log()
    const start = log.find((message) => message.method === "thread/start")
    const resume = log.find((message) => message.method === "thread/resume")
    return { start: start?.params.developerInstructions, resume: resume?.params.developerInstructions, resumed: Boolean(resume) }
  } finally {
    await fixture.dispose()
  }
}

test("the note follows the developer instructions the user configured, on start and resume", async () => {
  const given = await instructions({ result: { config: { developer_instructions: "Answer in Italian." } } })
  expect(given.start).toStartWith("Answer in Italian.\n\nYou are in OpenCode session ses_chat.")
  expect(given.resumed).toBe(true)
  expect(given.resume).toBe(given.start)
})

test("the note alone when none are configured; no note when they can't be read (theirs stay)", async () => {
  expect((await instructions({ result: { config: {} } })).start).toStartWith("You are in OpenCode session ses_chat.")
  const unreadable = await instructions({ error: { code: -32600, message: "nope" } })
  expect(unreadable.start).toBeUndefined()
  expect(unreadable.resume).toBeUndefined()
})
