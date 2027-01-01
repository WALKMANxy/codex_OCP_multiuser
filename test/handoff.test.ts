import { expect, test } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { CodexBridge } from "../src/codex-bridge.js"
import { buildHandoff, checkpointSummary, compactionDigest, COMPACTION_MARKER, foldedTail, promptHistory, recentEntries, restoreMessageIds, sessionHistory, storedHandoff, WAKE_TEXT, withAppliedCheckpoint, withMessageIdMarker } from "../src/handoff.js"

test("a checkpoint's summary ends before the recent context, whatever the texts hold", () => {
  const text = (summary: string, recent: string) =>
    `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\n${summary}\n</summary>\n\n<recent-context>\n[User]: ${recent}\n</recent-context>\n</conversation-checkpoint>`
  expect(checkpointSummary(text("talked about </summary> tags", "why does </summary> break?"))).toBe("talked about </summary> tags")
  expect(checkpointSummary(`<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n<summary>plain</summary>\n</conversation-checkpoint>`)).toBe("plain")
  // <recent-context> inside the summary, with no trailing block: not taken for OpenCode's.
  expect(checkpointSummary(`<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n<summary>mentions <recent-context> here</summary>\n</conversation-checkpoint>`)).toBe("mentions <recent-context> here")
})
import { serverFixture } from "./server-fixture.js"

const user = (id: string, text: string) => ({ type: "user", id, text })
const assistant = (id: string, providerID: string, text: string) => ({
  type: "assistant", id, model: { providerID }, content: [{ type: "text", text }],
})
const checkpoint = (id: string, summary: string, coverage?: { profileId: string; threadId: string }) => ({
  id, type: "compaction", status: "completed", summary, ...(coverage ? { metadata: { [COMPACTION_MARKER]: coverage } } : {}),
})
type Message = ReturnType<typeof user> | ReturnType<typeof assistant> | ReturnType<typeof checkpoint>

function call(messages: Message[]): LanguageModelV3CallOptions {
  const prompt: LanguageModelV3Prompt = messages.map((message) => {
    if ("summary" in message) {
      return { role: "user", content: [{
        type: "text",
        text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n<summary>${message.summary}</summary>\n</conversation-checkpoint>`,
      }] }
    }
    if ("model" in message) {
      // OpenCode can strip provider metadata when re-serializing conversation history.
      return { role: "assistant", content: message.content.map(({ text }) => ({ type: "text", text })) }
    }
    return { role: "user", content: [{ type: "text", text: message.text }] }
  })
  return {
    prompt,
    headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": messages.at(-1)?.id },
  }
}

test("foreign and cross-profile handoffs preserve history once and resume the original Codex thread when switching back", async () => {
  const fixture = await serverFixture({ homeThreadIds: true })
  const workHome = join(fixture.dir, ".codex1")
  await mkdir(workHome)
  const defaultId = fixture.profile.id
  const work = { ...fixture.profile, id: "codex1", codexHome: workHome, kind: "discovered" as const, removable: true }
  const history: Message[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir,
    paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    history: async () => history,
  })
  try {
    const first = bridge.model(fixture.profile, "gpt-a")
    const second = bridge.model(work, "gpt-b")
    const invoke = async (model: typeof first, id: string, text: string) => {
      history.push(user(id, text))
      const { stream } = await model.doStream(call(history))
      for await (const part of stream) expect(part.type).not.toBe("error")
    }
    history.push(user("u0", "Initial question"), assistant("foreign", "anthropic", "Prior answer from another model"))
    await invoke(first, "u1", "Continue in Codex")
    history.push(assistant("a1", defaultId, "First profile answer"))
    await invoke(first, "u2", "Same profile follow-up")
    history.push(assistant("a2", defaultId, "First profile second answer"))
    await invoke(second, "u3", "Switch profiles")
    history.push(assistant("b1", work.id, "Second profile answer"))
    await fixture.manager.stop(defaultId)
    await invoke(first, "u4", "Return to the first profile")
    history.push(assistant("a3", defaultId, "First profile now saw the handoff"))
    await invoke(first, "u5", "Continue again")

    const log = await fixture.log()
    const turns = log.filter((entry) => entry.method === "turn/start")
    const text = (id: string) => turns.find((entry) => entry.params.clientUserMessageId === id).params.input.map((part: { text: string }) => part.text)
    expect(text("u1")[0]).toContain("Prior answer from another model")
    expect(text("u2")).toEqual(["Same profile follow-up"])
    expect(text("u3")[0]).toContain("First profile second answer")
    expect(text("u4")[0]).toContain("[Historical user]: Switch profiles")
    expect(text("u4")[0]).toContain("[Historical assistant]: Second profile answer")
    expect(text("u4")[0]).not.toContain("First profile")
    expect(text("u5")).toEqual(["Continue again"])
    expect(log.filter((entry) => entry.method === "thread/start")).toHaveLength(2)
    expect(log.filter((entry) => entry.method === "thread/resume")).toHaveLength(1)
    expect(log.find((entry) => entry.method === "thread/resume").params.threadId).toBe(turns[0].params.threadId)
    expect(turns[2].params.threadId).not.toBe(turns[0].params.threadId)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a foreign compaction checkpoint is handed off once even after older messages are hidden", async () => {
  const fixture = await serverFixture({})
  const profileId = fixture.profile.id
  let history: Message[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    history: async () => history,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    async function send(messages: Message[]) {
      history = messages
      const { stream } = await model.doStream(call(history))
      for await (const part of stream) expect(part.type).not.toBe("error")
    }
    await send([user("u1", "Start")])
    history.push(assistant("a1", profileId, "Codex answer"))
    const coverage = await bridge.compactionCoverage(profileId, "chat")
    expect(coverage).toEqual({ profileId, threadId: "thread-1" })
    await send([checkpoint("c1", "Already in Codex", coverage), user("u2", "After own summary")])
    await send([checkpoint("c2", "What the foreign model learned"), user("u3", "After foreign summary")])
    await send([checkpoint("c2", "What the foreign model learned"), user("u4", "Next turn")])
    const log = await fixture.log()
    // Codex compacts for its own checkpoint, once; a foreign one is handed off instead.
    expect(log.filter((entry) => entry.method === "thread/compact/start")).toHaveLength(1)
    const turns = log.filter((entry) => entry.method === "turn/start")
    expect(turns[1].params.input.map((part: { text: string }) => part.text)).toEqual(["After own summary"])
    expect(turns[2].params.input[0].text).toContain("[Conversation checkpoint]: What the foreign model learned")
    expect(turns[3].params.input.map((part: { text: string }) => part.text)).toEqual(["Next turn"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("the compaction before a turn shows, and Stop interrupts it without starting the turn", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, turn: true, steps: [{ waitInterrupt: true }, { complete: "interrupted" }] } },
    turns: [[{ complete: "completed" }], [{ complete: "completed" }]],
  })
  const profileId = fixture.profile.id
  let history: Message[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    history: async () => history,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    history = [user("u1", "Start")]
    for await (const _ of (await model.doStream(call(history))).stream) {}
    history.push(assistant("a1", profileId, "Codex answer"))
    const coverage = await bridge.compactionCoverage(profileId, "chat")
    history = [checkpoint("c1", "Already in Codex", coverage), user("u2", "After the checkpoint")]
    const reader = (await model.doStream(call(history))).stream.getReader()
    let shown = ""
    while (!shown.includes("Compacting context…")) {
      const { value, done } = await reader.read()
      if (done) throw new Error("the stream ended before the compaction showed")
      if (value.type === "reasoning-delta") shown += value.delta
    }
    // Stopped once Codex is compacting (its turn ID known).
    while (!(await fixture.log()).some((entry) => entry.method === "thread/compact/start")) await new Promise((resolve) => setTimeout(resolve, 10))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = Date.now()
    await reader.cancel()
    while (!(await fixture.log()).some((entry) => entry.method === "turn/interrupt")) {
      if (Date.now() - started > 2_000) throw new Error("the compaction was never interrupted")
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    // The chat is free again at once; the stopped request started no turn.
    history.push(user("u3", "Next"))
    for await (const _ of (await model.doStream(call(history))).stream) {}
    expect(Date.now() - started).toBeLessThan(2_000)
    const log = await fixture.log()
    expect(log.filter((entry) => entry.method === "turn/start").map((entry) => entry.params.clientUserMessageId)).toEqual(["u1", "u3"])
    expect(log.filter((entry) => entry.method === "thread/compact/start")).toHaveLength(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a chat stopped while its session is read starts no compaction, and the next turn still compacts", async () => {
  const fixture = await serverFixture({ turns: [[{ complete: "completed" }], [{ complete: "completed" }]] })
  const profileId = fixture.profile.id
  let history: Message[] = []
  let slow = false
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    history: async () => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 300))
      return history
    },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    history = [user("u1", "Start")]
    for await (const _ of (await model.doStream(call(history))).stream) {}
    history.push(assistant("a1", profileId, "Codex answer"))
    const coverage = await bridge.compactionCoverage(profileId, "chat")
    history = [checkpoint("c1", "Already in Codex", coverage), user("u2", "After the checkpoint")]
    slow = true
    const reader = (await model.doStream(call(history))).stream.getReader()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 400))
    const compactions = async () => (await fixture.log()).filter((entry) => entry.method === "thread/compact/start").length
    expect(await compactions()).toBe(0)
    slow = false
    history.push(user("u3", "Next"))
    for await (const _ of (await model.doStream(call(history))).stream) {}
    expect(await compactions()).toBe(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("handoff is bounded plain text; large history keeps the newest exchange and an available checkpoint", () => {
  const summarized = call([
    checkpoint("c1", "pinned summary"),
    user("u1", "old user context ".repeat(2_000)),
    assistant("a1", "foreign", "recent answer"),
    user("u2", "new request"),
  ])
  summarized.prompt.unshift({ role: "system", content: "system data" })
  summarized.prompt.splice(-1, 0, {
    role: "assistant",
    content: [{ type: "reasoning", text: "private reasoning" }],
  })
  const handoff = buildHandoff(promptHistory(summarized.prompt), "codex-default")
  expect(handoff?.text.length).toBeLessThanOrEqual(16_000)
  expect(handoff?.text).toContain("pinned summary")
  expect(handoff?.text).toContain("recent answer")
  expect(handoff?.text).not.toContain("system data")
  expect(handoff?.text).not.toContain("private reasoning")
  expect(handoff?.text).not.toContain("new request")
  expect(sessionHistory([user("different", "Different turn")], "unknown")).toBeUndefined()
})

test("local notices never cover earlier history or take credit for a mixed reply", () => {
  const profileId = "codex-default"
  const local = {
    type: "text" as const, text: "Quota notice", providerOptions: { [profileId]: { codexLocal: true } },
  }
  const other = { type: "text" as const, text: "Foreign reply", providerOptions: { other: { codexMultiuser: true } } }
  const stored = { threadId: "thread", lastTurnId: "turn", lastUserMessageId: "u1" }
  const fromPrompt = promptHistory([
    { role: "user", content: [{ type: "text", text: "Answered" }], providerOptions: { codexMultiuser: { messageId: "u1" } } },
    { role: "assistant", content: [local, other] },
    { role: "user", content: [{ type: "text", text: "Waiting" }] },
    { role: "assistant", content: [local] },
    { role: "user", content: [{ type: "text", text: "Next" }] },
  ])
  const fromSession = sessionHistory([
    user("u1", "Answered"), { ...assistant("a1", "other", ""), content: [local, other] },
    user("u2", "Waiting"), { ...assistant("a2", profileId, ""), content: [local] },
  ])!
  for (const history of [fromPrompt, fromSession]) {
    const text = buildHandoff(history, profileId, stored)?.text
    expect(text).toContain("[Historical assistant]: Foreign reply")
    expect(text).toContain("[Historical user]: Waiting")
    expect(text).not.toContain("Quota notice")
    expect(text).not.toContain("Answered")
  }
})

test("side questions (/btw) stay out of a handoff's history, as boundaries only", () => {
  const prompt = call([user("u1", "hello"), user("u2", "/btw are you there?"), assistant("a1", "other", "Yes."), user("u3", "go on")]).prompt
  expect(promptHistory(prompt).filter((entry) => entry.role === "user").map((entry) => entry.text)).toEqual(["hello", ""])
  expect(sessionHistory([user("u1", "hello"), user("u2", "/btw are you there?")])?.map((entry) => entry.text)).toEqual(["hello", ""])
  expect(buildHandoff(promptHistory(prompt), "codex-default")?.text).not.toContain("are you there")
})

test("a kept stretch is read by OpenCode's own labels: what is still to be answered comes after the last output", () => {
  const recent = [
    "[User]: go", "[Assistant]: on it", '[Assistant tool call]: bash({"command":"ls"})\n[Tool result]: "a\\nb"',
    "[Synthetic context]: <result>\n\nof two paragraphs</result>", "[Shell]: ls\nREADME.md",
    "[User]: The working directory has been changed to D:\\other.", "[User]: and this?",
  ].join("\n\n")
  expect(recentEntries(recent)).toEqual([
    { role: "user", text: "go" }, { role: "assistant", text: "on it" },
    { role: "assistant", text: 'bash({"command":"ls"})' }, { role: "assistant", text: '"a\\nb"' },
    { role: "user", text: "<result>\n\nof two paragraphs</result>" }, { role: "user", text: "and this?" },
  ])
  // Known ones keep their IDs, the same text twice included; the rest go as text.
  const known = [{ id: "r1", text: "same", attachments: false }, { id: "r2", text: "same\r\n", attachments: false }]
  const tail = foldedTail("[Tool error]: no\n\n[Synthetic context]: same\n\n[Synthetic context]: same\n\n[User]: new", known)
  expect(tail.map(({ id, content }) => [id, content[0].text])).toEqual([["r1", "same"], ["r2", "same"], [undefined, "new"]])
  expect(foldedTail("[User]: go\n\n[Assistant]: done", known)).toEqual([])
  expect(foldedTail(undefined, known)).toEqual([])
})

test("the wake text stays out of handoff history, from the prompt and from the session", () => {
  const messages = [user("u1", "build it"), assistant("a1", "other", "built"), user("w1", WAKE_TEXT), assistant("a2", "other", "tests pass"), user("u2", "next")]
  for (const history of [promptHistory(call(messages).prompt), sessionHistory(messages)!]) {
    expect(history.filter((entry) => entry.role === "user").map((entry) => entry.text).slice(0, 2)).toEqual(["build it", ""])
    expect(buildHandoff(history, "codex-default")?.text).not.toContain(WAKE_TEXT)
  }
})

test("a checkpoint goes to Codex as the request has it, and is still known by its stored text", () => {
  const stored = [
    { role: "checkpoint" as const, text: "older digest" },
    { role: "checkpoint" as const, text: "digest" },
    { role: "user" as const, text: "and now?", id: "u2" },
  ]
  const request = [{ role: "checkpoint" as const, text: "Claude's own summary\n\ndigest\n", recent: "[User]: kept" }]
  const plain = buildHandoff(withAppliedCheckpoint(stored, [{ role: "checkpoint", text: "digest" }]), "codex-default")!
  const full = buildHandoff(withAppliedCheckpoint(stored, request), "codex-default")!
  expect(plain.text).not.toContain("Claude's own summary")
  expect(full.text).toContain("[Conversation checkpoint]: Claude's own summary\n\ndigest")
  expect(full.text).toContain("[User]: kept")
  expect(full.checkpoint).toBe(plain.checkpoint!)
  // Another checkpoint than the stored one: left as it is.
  expect(withAppliedCheckpoint(stored, [{ role: "checkpoint", text: "something else" }])).toEqual(stored)
  expect(withAppliedCheckpoint(stored, [])).toEqual(stored)
})

test("a compaction set off by the message itself is handed over, though OpenCode stores it after that message", () => {
  const before = [
    { role: "checkpoint" as const, text: "older digest", id: "c1" },
    { role: "user" as const, text: "ship it", id: "u1" },
    { role: "assistant" as const, text: "shipped", id: "a1", profileId: "claude1" },
  ]
  const whole = [...before, { role: "user" as const, text: "and now?", id: "u2" }, { role: "checkpoint" as const, text: "digest", id: "c2" }]
  const request = [{ role: "checkpoint" as const, text: "Claude's own summary\n\ndigest", recent: "[User]: kept" }]
  const handoff = storedHandoff(before, whole, request, "codex-default")!
  expect(handoff.text).toContain("Claude's own summary\n\ndigest")
  expect(handoff.text).toContain("[User]: kept")
  expect(handoff.text).not.toContain("older digest")
  // Nothing of another model's to hand over: Codex has it all in its thread.
  const own = before.map((message) => message.role === "assistant" ? { ...message, profileId: "codex-default" } : message)
  expect(storedHandoff(own, whole, request, "codex-default", { threadId: "t", lastTurnId: "turn" } as any)).toBeUndefined()
  // The request starts from another checkpoint than the newest stored one.
  expect(storedHandoff(before, whole, [{ role: "checkpoint", text: "older digest" }], "codex-default")!.text).toContain("older digest")
})

test("another model's turn of only tool calls is handed over too, with the checkpoint its next message set off", () => {
  const raw = [
    user("u0", "old"),
    { type: "assistant", id: "a0", model: { providerID: "claude1" }, content: [{ type: "tool", id: "c", name: "execute", state: { status: "completed" } }] },
    user("u2", "next"),
    checkpoint("cp", "must preserve sqlite"),
  ]
  const request = [{ role: "checkpoint" as const, text: "must preserve sqlite", recent: "[User]: old\n\n[Assistant tool call]: execute\n\n[User]: first\n\n[User]: next" }]
  const { text } = storedHandoff(sessionHistory(raw, "u2")!, sessionHistory(raw)!, request, "codex-default", undefined, ["first", "next"])!
  expect(text).toContain("must preserve sqlite")
  expect(text).toContain("[User]: old")
  // Codex gets the messages themselves: not a second time in the recent context.
  expect(text).not.toMatch(/first|next/)
  expect(buildHandoff(request, "codex-default", undefined, ["first", "next"])!.text).not.toMatch(/first|next/)
  // One it answered since, with the same words, stays.
  expect(buildHandoff([...request, { role: "assistant", text: "done", profileId: "claude1" }], "codex-default", undefined, ["next"])!.text).toContain("[User]: next")
  // This profile's own turn is no reason for one, nor is a reply with nothing in it.
  const thread = { threadId: "t", lastTurnId: "turn" } as any
  expect(storedHandoff(sessionHistory(raw, "u2")!, sessionHistory(raw)!, request, "claude1", thread)).toBeUndefined()
  expect(sessionHistory([{ type: "assistant", id: "a", model: { providerID: "claude1" }, content: [] }])).toEqual([])
})

test("messages Codex gets again aren't in the handoff too, when a subagent's result or a wake-up ends them", () => {
  const handoff = (last: string, current: string[]) => buildHandoff([{
    role: "checkpoint", text: "must preserve sqlite", recent: `[User]: old\n\n[Assistant]: checked\n\n[User]: first\n\n[Synthetic context]: ${last}`,
  }], "codex", undefined, current)!.text
  for (const text of [handoff("tests passed", ["first", "tests passed"]), handoff(WAKE_TEXT, ["first", WAKE_TEXT]), handoff(WAKE_TEXT, ["first"])]) {
    expect(text).toContain("[Assistant]: checked")
    expect(text).not.toMatch(/first|tests passed|Background work/)
  }
  const quoted = `Explain this log entry:\n[Synthetic context]: ${WAKE_TEXT}`
  expect(buildHandoff([{ role: "checkpoint", text: "s", recent: `[Assistant]: checked\n\n[User]: first\n\n[User]: ${quoted}` }], "codex", undefined, ["first", quoted])!.text).not.toMatch(/first|Explain/)
  const quote = "Look at this:\n[Assistant]: disk full"
  expect(foldedTail(`[User]: old\n\n[Synthetic context]: ${quote}`, [{ id: "u1", text: "old", attachments: false }, { id: "u2", text: quote, attachments: false }])
    .map((message) => [message.id, message.content[0].text])).toEqual([["u1", "old"], ["u2", quote]])
})

test("a kept message that quotes a transcript is still to be answered, whole", () => {
  const known = (id: string, text: string) => ({ id, text, attachments: false })
  const quote = "Please analyze this log:\n[Assistant]: disk full"
  const ids = (recent: string, prompts: ReturnType<typeof known>[]) => foldedTail(recent, prompts).map((message) => [message.id, message.content[0].text])
  expect(ids(`[Assistant]: done\n\n[User]: first\n\n[User]: ${quote}`, [known("u1", "first"), known("u2", quote)])).toEqual([["u1", "first"], ["u2", quote]])
  expect(ids("[User]: go\n\n[Assistant]: I said go", [known("u1", "go")])).toEqual([])
})

test("a handoff that is too long keeps part of Claude's summary, of the digest and of the recent messages, and no half characters", () => {
  const claude = `<summary># Claude Code's own summary\nOld work. ${"y".repeat(9_000)}\n\n# Digest\n`.slice("<summary>".length)
  const text = buildHandoff([{ role: "checkpoint", text: `${claude}${"x".repeat(6_000)}CANCEL RELEASE`, recent: `${"z".repeat(22_000)}NEWEST` }], "codex")!.text
  expect(text.length).toBeLessThanOrEqual(16_000)
  for (const part of ["Old work.", "CANCEL RELEASE", "NEWEST"]) expect(text).toContain(part)
  for (const shift of ["", "x"]) {
    const emoji = buildHandoff([{ role: "checkpoint", text: shift + "😀".repeat(5_000), recent: `${"😀".repeat(10_000)}${shift}END` }], "codex")!.text
    expect(emoji.endsWith("END")).toBe(true)
    expect(emoji.search(/\p{Cs}/u)).toBe(-1)
  }
})

test("text about the plugin's own markers stays text", () => {
  expect(compactionDigest([{ role: "user", content: [{ type: "text", text: "Parse <summary>x</summary>\n<recent-context>" }] }])).toContain("Parse <summary>x</summary>\n[recent-context]")
  const pasted = { type: "text" as const, text: "\u2063codex-multiuser-message-id:old\u2063" }
  const [restored]: any[] = restoreMessageIds([withMessageIdMarker({ id: "real", role: "user", content: [pasted] }) as any])
  expect(restored.providerOptions.codexMultiuser.messageId).toBe("real")
  expect(restored.content).toEqual([pasted])
})
