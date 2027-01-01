import { describe, expect, test } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { QUIET_TEXT, CodexBridge, autoCompactLimit, type ApprovalInput } from "../src/codex-bridge.js"
import type { ApprovalMode } from "../src/registry.js"
import { ServerManager } from "../src/server-manager.js"
import { ThreadStore } from "../src/thread-store.js"
import { serverFixture } from "./server-fixture.js"

const notify = (method: string, params: Record<string, unknown> = {}) => ({
  notify: { method, params: { threadId: "$THREAD", turnId: "$TURN", ...params } },
})
const delta = (text: string) => notify("item/agentMessage/delta", { itemId: "reply", delta: text })
const usage = (inputTokens: number, outputTokens: number) => notify("thread/tokenUsage/updated", {
  tokenUsage: { last: { inputTokens, cachedInputTokens: 10, outputTokens, reasoningOutputTokens: 2 }, modelContextWindow: 123 },
})
const call = (text: string, id: string, sessionId = "chat"): LanguageModelV3CallOptions => ({
  headers: { "x-opencode-session-id": sessionId, "x-opencode-user-message-id": id, "x-opencode-variant": "low" },
  prompt: [
    { role: "user", content: [{ type: "text", text: "Old context" }] },
    { role: "assistant", content: [{ type: "text", text: "Old reply" }] },
    { role: "user", content: [{ type: "text", text }] },
  ],
})

test("mode changes use sticky turn overrides and leaving Plan restores Default collaboration", async () => {
  const fixture = await serverFixture({})
  let mode: ApprovalMode = "auto"
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, effort: "low", fast: false, mode }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    for (const [index, choice] of (["auto", "plan", "plan", "full-access", "ask"] as const).entries()) {
      mode = choice
      await drain((await model.doStream(call(choice, `u${index}`))).stream)
    }
    const log = await fixture.log()
    expect(log.find((message) => message.method === "thread/start")?.params).toMatchObject({
      sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user",
    })
    const turns = log.filter((message) => message.method === "turn/start").map((message) => message.params)
    expect(turns[1]).toMatchObject({
      collaborationMode: { mode: "plan", settings: { reasoning_effort: "low", developer_instructions: null } },
      sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request", approvalsReviewer: "user",
    })
    expect(turns[2].collaborationMode).toBeUndefined()
    expect(turns[3]).toMatchObject({
      collaborationMode: { mode: "default" }, sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never", approvalsReviewer: "user",
    })
    expect(turns[4]).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false }, approvalPolicy: "untrusted", approvalsReviewer: "user",
    })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

async function drain(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

test("turns send only new user input, resume after process replacement and report last-call usage", async () => {
  const fixture = await serverFixture({ turns: [[usage(20, 7), delta("pong"), usage(30, 5), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir,
    paths: { homeDir: fixture.dir },
    selection: (_, model, effort) => ({ model, effort, fast: false }),
    session: async () => ({ title: "Short conversation" }),
  })
  const model = bridge.model(fixture.profile, "gpt-test")
  try {
    const firstCall = call("ping", "u1")
    firstCall.prompt = firstCall.prompt.slice(-1)
    const first = await drain((await model.doStream(firstCall)).stream)
    expect(first.find((part) => part.type === "text-delta")).toMatchObject({ delta: "pong" })
    expect(first.find((part) => part.type === "finish")).toMatchObject({
      // The first request's output (7) is in the last one's input (30): with the whole output, the real 35.
      usage: { inputTokens: { total: 23, noCache: 20, cacheRead: 3 }, outputTokens: { total: 12, text: 8, reasoning: 4 } },
    })
    await fixture.manager.stop(fixture.profile.id)
    await drain((await model.doStream(call("again", "u2"))).stream)
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "thread/start")).toHaveLength(1)
    expect(log.find((message) => message.method === "thread/resume")?.params).toMatchObject({
      threadId: "thread-1", excludeTurns: true, config: { model_reasoning_effort: "low", model_reasoning_summary: "auto" },
    })
    expect(log.find((message) => message.method === "thread/name/set")?.params).toEqual({ threadId: "thread-1", name: "Short conversation" })
    expect(log.filter((message) => message.method === "turn/start").map((message) => message.params)).toEqual([
      { threadId: "thread-1", clientUserMessageId: "u1", input: [{ type: "text", text: "ping", text_elements: [] }] },
      { threadId: "thread-1", clientUserMessageId: "u2", input: [{ type: "text", text: "again", text_elements: [] }] },
    ])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

describe("a subagent's child-thread work feeds the live status only; the chat gets start and finish lines", () => {
  const child = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "kid", ...params } } })
  const childWork = [
    child("turn/started", { turn: { id: "kt", status: "inProgress", items: [] } }),
    child("item/started", { turnId: "kt", item: { type: "commandExecution", id: "c1", command: "ls", commandActions: [], cwd: "." } }),
    child("item/started", { turnId: "kt", item: { type: "commandExecution", id: "c2", command: "wc -l", commandActions: [], cwd: "." } }),
  ]
  // The commands end with the task (one still running would be shown as such).
  const childEnd = [
    child("item/completed", { turnId: "kt", item: { type: "commandExecution", id: "c1", command: "ls", commandActions: [], cwd: ".", status: "completed", exitCode: 0 } }),
    child("item/completed", { turnId: "kt", item: { type: "commandExecution", id: "c2", command: "wc -l", commandActions: [], cwd: ".", status: "completed", exitCode: 0 } }),
    child("item/completed", { turnId: "kt", item: { type: "agentMessage", id: "m1", text: "42 files" } }),
    child("turn/completed", { turn: { id: "kt", status: "completed", items: [], error: null, durationMs: 1200 } }),
  ]
  const parentStart = notify("item/started", { item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "counter" } })
  // Codex's own parent signal: completed, with no result.
  const parentEnd = notify("item/completed", { item: { type: "subAgentActivity", id: "a2", kind: "completed", agentThreadId: "kid", agentPath: "counter" } })
  const orders: Record<string, unknown[]> = {
    "parent first": [parentStart, ...childWork, { sleep: 50 }, parentEnd, ...childEnd],
    // The child's events arrive before the parent item that names it: held, then replayed.
    "child first": [...childWork, { sleep: 50 }, parentStart, ...childEnd, parentEnd],
    // Codex's thread lineage names it before any parent item.
    "thread/started lineage": [
      { notify: { method: "thread/started", params: { thread: { id: "kid", parentThreadId: "$THREAD", agentNickname: "counter" } } } },
      ...childWork, { sleep: 50 }, ...childEnd, parentEnd,
    ],
    // The whole child task is held; the legacy spawn result names it with a final snapshot.
    "finished spawn snapshot": [
      ...childWork, ...childEnd, { sleep: 50 },
      notify("item/completed", { item: { type: "collabAgentToolCall", id: "sp", tool: "spawnAgent", status: "completed", receiverThreadIds: ["kid"], prompt: "Count files", model: null, agentsStates: { kid: { status: "completed", message: "snapshot" } } } }),
    ],
  }
  const grandkid = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "gk", ...params } } })
  orders["grandchild named only by a held child item"] = [
    child("turn/started", { turn: { id: "kt", status: "inProgress", items: [] } }),
    child("item/completed", { turnId: "kt", item: { type: "collabAgentToolCall", id: "sp2", tool: "spawnAgent", status: "completed", receiverThreadIds: ["gk"], prompt: "Dig", model: null, agentsStates: { gk: { status: "running", message: null } } } }),
    grandkid("turn/started", { turn: { id: "gt", status: "inProgress", items: [] } }),
    grandkid("item/started", { turnId: "gt", item: { type: "commandExecution", id: "g1", command: "find .", commandActions: [], cwd: "." } }),
    grandkid("item/completed", { turnId: "gt", item: { type: "commandExecution", id: "g1", command: "find .", commandActions: [], cwd: ".", status: "completed", exitCode: 0 } }),
    grandkid("turn/completed", { turn: { id: "gt", status: "completed", items: [], error: null, durationMs: 500 } }),
    ...childWork.slice(1), { sleep: 50 }, parentStart, ...childEnd, parentEnd,
  ]
  const expected: Record<string, string> = {
    "grandchild named only by a held child item":
      "▸ Subagent counter started\n▸ Subagent subagent started: Dig\n✓ Subagent subagent completed in 0s · 1 tool\n✓ Subagent counter completed in 1s · 2 tools: 42 files\n",
    "finished spawn snapshot": "▸ Subagent subagent started: Count files\n✓ Subagent subagent completed in 1s · 2 tools: 42 files\n",
  }
  for (const [name, steps] of Object.entries(orders)) {
    test(name, async () => {
      const fixture = await serverFixture({ turns: [[...steps, delta("done"), { complete: "completed" }]] })
      const events: { sessionId: string; items: any[] }[] = []
      const bridge = new CodexBridge(fixture.manager, {
        cwd: fixture.dir,
        paths: { homeDir: fixture.dir },
        selection: (_, model, effort) => ({ model, effort, fast: false }),
        onActivity: (_profileId, sessionId, items) => events.push({ sessionId, items: [...items] }),
      })
      try {
        const single = call("count", "u1", "act-chat")
        single.prompt = single.prompt.slice(-1)
        const parts = await drain((await bridge.model(fixture.profile, "gpt-test").doStream(single)).stream)
        const lines = parts.filter((p) => p.type === "reasoning-delta").map((p: any) => p.delta).join("")
        expect(lines).toBe(expected[name] ?? "▸ Subagent counter started\n✓ Subagent counter completed in 1s · 2 tools: 42 files\n")
        expect(events[0]).toMatchObject({ sessionId: "act-chat", items: [{ id: "kid", kind: "subagent" }] })
        expect(events.at(-1)?.items).toEqual([])
        expect(bridge.getActivity(fixture.profile.id, "act-chat")).toEqual([])
      } finally {
        await bridge.dispose()
        await fixture.dispose()
      }
    })
  }
})

test("a subagent spawned in one message and reused in a later one is still the chat's", async () => {
  const child = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "kid", ...params } } })
  const fixture = await serverFixture({ turns: [
    [
      notify("item/started", { item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "/root/helper" } }),
      child("turn/started", { turn: { id: "k1", rootTurnId: "$TURN", status: "inProgress", items: [] } }),
      child("turn/completed", { turn: { id: "k1", rootTurnId: "$TURN", status: "completed", items: [], error: null } }),
      { complete: "completed" },
    ],
    [
      // The next message sends it more work: Codex starts its turn with this turn's root.
      notify("item/completed", { item: { type: "collabAgentToolCall", id: "si", tool: "sendInput", status: "completed", receiverThreadIds: ["kid"], agentsStates: {} } }),
      child("turn/started", { turn: { id: "k2", rootTurnId: "$TURN", status: "inProgress", items: [] } }),
      child("item/started", { turnId: "k2", item: { type: "commandExecution", id: "c2", command: "dir", commandActions: [], cwd: "." } }),
      { request: { method: "item/commandExecution/requestApproval", params: { threadId: "kid", turnId: "k2", itemId: "c2", command: "dir" }, background: true } },
      { sleep: 100 },
      child("turn/completed", { turn: { id: "k2", rootTurnId: "$TURN", status: "completed", items: [], error: null } }),
      { complete: "completed" },
    ],
  ] })
  const seen: ApprovalInput[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => { seen.push(input) },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("spawn a helper", "u1", "reuse-chat"))).stream)
    await drain((await model.doStream(call("ask the helper again", "u2", "reuse-chat"))).stream)
    expect(seen.map((input) => input.resources)).toEqual([["dir"]])
    expect((await fixture.log()).filter((message) => message.result?.decision).map((message) => message.result.decision)).toEqual(["accept"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Codex's message phase reaches OpenCode as native.phase under the profile's metadata", async () => {
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: { type: "agentMessage", id: "c1", phase: "commentary", text: "" } }),
    notify("item/agentMessage/delta", { itemId: "c1", delta: "Checking." }),
    notify("item/completed", { item: { type: "agentMessage", id: "c1", phase: "commentary", text: "Checking." } }),
    notify("item/started", { item: { type: "agentMessage", id: "f1", phase: "final_answer", text: "" } }),
    notify("item/agentMessage/delta", { itemId: "f1", delta: "Done." }),
    notify("item/completed", { item: { type: "agentMessage", id: "f1", phase: "final_answer", text: "Done." } }),
    { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, { cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }) })
  try {
    const parts = await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("go", "u1"))).stream)
    const starts = parts.filter((p) => p.type === "text-start") as any[]
    expect(starts.map((p) => p.providerMetadata?.[fixture.profile.id])).toEqual([
      { phase: "commentary", codexMultiuser: true },
      { phase: "final_answer", codexMultiuser: true },
    ])
    expect(starts.every((p) => !("codexPhase" in (p.providerMetadata ?? {})))).toBe(true)
    // Two blocks, never one run-on text: commentary ends before the answer starts.
    const blocks = parts.filter((p) => p.type === "text-start" || p.type === "text-delta" || p.type === "text-end").map((p: any) => `${p.type}:${p.id}${p.delta ? `:${p.delta}` : ""}`)
    expect(new Set(starts.map((p) => p.id)).size).toBe(2)
    expect(blocks).toEqual([`text-start:${starts[0].id}`, `text-delta:${starts[0].id}:Checking.`, `text-end:${starts[0].id}`, `text-start:${starts[1].id}`, `text-delta:${starts[1].id}:Done.`, `text-end:${starts[1].id}`])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a failed first turn leaves the thread to be named by the retry", async () => {
  const fixture = await serverFixture({ turns: [[{ complete: "failed", error: { message: "boom" } }], [{ complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    session: async () => ({ title: "Named chat" }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("first", "u1"))).stream)
    expect((await fixture.log()).some((message) => message.method === "thread/name/set")).toBe(false)
    await drain((await model.doStream(call("first", "u1"))).stream)
    await drain((await model.doStream(call("second", "u2"))).stream)
    const names = (await fixture.log()).filter((message) => message.method === "thread/name/set").map((message) => message.params)
    expect(names).toEqual([{ threadId: "thread-1", name: "Named chat" }])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("an admitted follow-up steers the active turn and is not resubmitted", async () => {
  const fixture = await serverFixture({
    turns: [[delta("partial"), { sleep: 200 }, { complete: "completed" }]],
    steers: [[{ sleep: 100 }, delta(" follow-up")]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  const model = bridge.model(fixture.profile, "gpt-test")
  try {
    const first = drain((await model.doStream(call("start", "u1"))).stream)
    expect(await bridge.steerSession("chat", "u2", "continue")).toBe(true)
    // The step ends for the steered message; OpenCode's request for it continues the same turn.
    // (Codex answers it after the step ended: that output belongs to the next step.)
    const texts = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)
    const firstStep = await first
    expect(texts(firstStep)).toEqual(["partial"])
    expect(firstStep.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steer" } })
    const next = call("continue", "u2")
    next.prompt.splice(-1, 0, { role: "assistant", content: [{ type: "text", text: "partial" }] })
    const secondStep = await drain((await model.doStream(next)).stream)
    expect(texts(secondStep)).toEqual([" follow-up"])
    expect(secondStep.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "completed" } })
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
    expect(log.find((message) => message.method === "turn/steer")?.params).toMatchObject({
      threadId: "thread-1", expectedTurnId: "turn-1", clientUserMessageId: "u2",
    })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a message OpenCode sends while a turn runs is steered once, never sent to Codex again with the next one", async () => {
  const fixture = await serverFixture({
    turns: [[delta("partial"), { sleep: 400 }, { complete: "completed" }], [delta("ok"), { complete: "completed" }]],
    steers: [[]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  const model = bridge.model(fixture.profile, "gpt-test")
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  const at = (prompt: LanguageModelV3CallOptions["prompt"], id: string): LanguageModelV3CallOptions => ({
    headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id, "x-opencode-variant": "low" }, prompt,
  })
  try {
    const reader = (await model.doStream(at([user("start", "u1")], "u1"))).stream.getReader()
    while ((await reader.read()).value?.type !== "text-delta") {}
    // OpenCode's own request for a message sent meanwhile: Codex takes it as a steer, no reply of its own.
    const second = await drain((await model.doStream(at([user("start", "u1"), user("also this", "u2")], "u2"))).stream)
    expect(second.flatMap((part) => part.type === "text-delta" ? [part.delta] : [])).toEqual([QUIET_TEXT])
    while (!(await reader.read()).done) {}
    const history = [user("start", "u1"), { role: "assistant" as const, content: [{ type: "text" as const, text: "partial" }] }, user("also this", "u2")]
    await drain((await model.doStream(at([...history, user("next", "u3")], "u3"))).stream)
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "turn/steer").map((message) => message.params.clientUserMessageId)).toEqual(["u2"])
    expect(log.filter((message) => message.method === "turn/start").at(-1)!.params.input.map((part: any) => part.text)).toEqual(["next"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("messages merged into a follow-up turn that is stopped early are all known as sent", async () => {
  const fixture = await serverFixture({
    turns: [
      [delta("partial"), { sleep: 100 }, { complete: "completed" }],
      [{ waitInterrupt: true }, { complete: "interrupted" }],
      [delta("ok"), { complete: "completed" }],
    ],
    steers: [[]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  const model = bridge.model(fixture.profile, "gpt-test")
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  const at = (prompt: LanguageModelV3CallOptions["prompt"], id: string, abortSignal?: AbortSignal): LanguageModelV3CallOptions => ({
    headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id, "x-opencode-variant": "low" }, prompt, abortSignal,
  })
  try {
    const first = drain((await model.doStream(at([user("one", "u1")], "u1"))).stream)
    expect(await bridge.steerSession("chat", "u2", "two")).toBe(true)
    await first
    await sleep(300)
    // The turn ended before OpenCode's request: the two messages it brings start one follow-up turn.
    const history = [user("one", "u1"), { role: "assistant" as const, content: [{ type: "text" as const, text: "partial" }] }, user("two", "u2"), user("three", "u3"), user("four", "u4")]
    const stop = new AbortController()
    const followUp = drain((await model.doStream(at(history, "u4", stop.signal))).stream)
    const start = Date.now()
    while ((await fixture.log()).filter((message) => message.method === "turn/start").length < 2 && Date.now() - start < 3_000) await sleep(20)
    stop.abort()
    await followUp
    await drain((await model.doStream(at([...history, user("five", "u5")], "u5"))).stream)
    const starts = (await fixture.log()).filter((message) => message.method === "turn/start").map((message) => message.params.input.map((part: any) => part.text))
    expect(starts).toEqual([["one"], ["three", "four"], ["five"]])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("abort interrupts only the active turn and finishes as stop", async () => {
  const fixture = await serverFixture({ turns: [[delta("working"), { waitInterrupt: true }, { complete: "interrupted" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const abort = new AbortController()
    const { stream } = await bridge.model(fixture.profile, "gpt-test").doStream({ ...call("start", "u1"), abortSignal: abort.signal })
    const reader = stream.getReader()
    while ((await reader.read()).value?.type !== "text-delta") {}
    abort.abort()
    let finish
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.type === "finish") finish = value
    }
    expect(finish?.finishReason).toEqual({ unified: "stop", raw: "interrupted" })
    expect((await fixture.log()).find((message) => message.method === "turn/interrupt")?.params).toEqual({ threadId: "thread-1", turnId: "turn-1" })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("overlapping chats share a process and keep their stream events separate", async () => {
  const fixture = await serverFixture({ turns: [
    [delta("first"), { waitInterrupt: true }, delta("first end"), { complete: "interrupted" }],
    [delta("second"), { complete: "completed" }],
  ] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const first = (await model.doStream(call("one", "u1", "one"))).stream.getReader()
    for (let found = false; !found;) {
      const { done, value } = await first.read()
      if (done) throw new Error("Missing first turn delta")
      found = value.type === "text-delta" && value.delta === "first"
    }
    const second = await drain((await model.doStream(call("two", "u2", "two"))).stream)
    expect(second.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["second"])
    bridge.interruptSession("one")
    const seen: string[] = []
    while (true) {
      const { done, value } = await first.read()
      if (done) break
      if (value.type === "text-delta") seen.push(value.delta)
    }
    expect(seen).toEqual(["first end"])
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "initialize")).toHaveLength(1)
    expect(log.find((message) => message.method === "turn/interrupt")?.params).toEqual({ threadId: "thread-1", turnId: "turn-1" })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a non-steerable turn queues the follow-up for a new turn on the same thread", async () => {
  const fixture = await serverFixture({
    handlers: { "turn/steer": { error: { code: -32600, message: "Invalid request", data: { activeTurnNotSteerable: { turnKind: "review" } } } } },
    turns: [[delta("first"), { waitInterrupt: true }, { complete: "interrupted" }], [delta("queued"), { complete: "completed" }]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const first = drain((await model.doStream(call("one", "u1"))).stream)
    expect(await bridge.steerSession("chat", "u2", "queued")).toBe(false)
    const second = drain((await model.doStream(call("queued", "u2"))).stream)
    bridge.interruptSession("chat")
    await first
    expect((await second).some((part) => part.type === "text-delta" && part.delta === "queued")).toBe(true)
    const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
    expect(turns.map((message) => [message.params.threadId, message.params.clientUserMessageId])).toEqual([["thread-1", "u1"], ["thread-1", "u2"]])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("native file approval requires a matching started item and honors OpenCode's decision", async () => {
  const approval = (itemId: string) => ({
    request: { method: "item/fileChange/requestApproval", params: { threadId: "$THREAD", turnId: "$TURN", itemId } },
  })
  const fixture = await serverFixture({ turns: [[
    approval("unknown-item"),
    notify("item/started", { item: { type: "fileChange", id: "patch", changes: [{ path: "example.txt", kind: { type: "add" }, diff: "+text" }] } }),
    approval("patch"),
    { complete: "completed" },
  ]] })
  const seen: ApprovalInput[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir,
    paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => { seen.push(input) },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("patch", "u1"))).stream)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ action: "codex.edit", sessionID: "chat", resources: ["example.txt"], save: ["example.txt"] })
    expect((await fixture.log()).filter((message) => message.result?.decision).map((message) => message.result.decision)).toEqual(["decline", "accept"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a subagent's request that arrives before the parent names it waits, then takes the normal checks", async () => {
  const child = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "kid", ...params } } })
  const fixture = await serverFixture({ turns: [[
    // Codex's root turn ties this subagent turn to the chat's turn.
    child("turn/started", { turn: { id: "kt", rootTurnId: "$TURN", status: "inProgress", items: [] } }),
    child("item/started", { turnId: "kt", item: { type: "commandExecution", id: "cmd", command: "ls", commandActions: [], cwd: "." } }),
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "kid", turnId: "kt", itemId: "cmd", command: "ls" }, background: true } },
    // Named by a collab item, but its turn's root is another chain of work: not this chat's.
    { notify: { method: "turn/started", params: { threadId: "other", turn: { id: "ot", rootTurnId: "elsewhere", status: "inProgress", items: [] } } } },
    { notify: { method: "item/started", params: { threadId: "other", turnId: "ot", item: { type: "commandExecution", id: "oc", command: "whoami", commandActions: [], cwd: "." } } } },
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "other", turnId: "ot", itemId: "oc", command: "whoami" }, background: true } },
    notify("item/completed", { item: { type: "collabAgentToolCall", id: "w", tool: "wait", status: "completed", receiverThreadIds: ["other"], agentsStates: {} } }),
    // After that adoption, live requests: the foreign thread's is still refused; the subagent's own is asked.
    { notify: { method: "item/started", params: { threadId: "other", turnId: "ot", item: { type: "commandExecution", id: "oc2", command: "whoami", commandActions: [], cwd: "." } } } },
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "other", turnId: "ot", itemId: "oc2", command: "whoami" }, background: true } },
    // Same root as this chat (a send_input can do that), but never spawned by it: refused.
    { notify: { method: "turn/started", params: { threadId: "woken", turn: { id: "wt", rootTurnId: "$TURN", status: "inProgress", items: [] } } } },
    { notify: { method: "item/started", params: { threadId: "woken", turnId: "wt", item: { type: "commandExecution", id: "wc", command: "whoami", commandActions: [], cwd: "." } } } },
    notify("item/completed", { item: { type: "collabAgentToolCall", id: "si", tool: "sendInput", status: "completed", receiverThreadIds: ["woken"], agentsStates: {} } }),
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "woken", turnId: "wt", itemId: "wc", command: "whoami" }, background: true } },
    { sleep: 20 },
    // An unrelated thread's request is declined once its wait runs out.
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "stranger", turnId: "st", itemId: "x", command: "rm -rf /" }, background: true } },
    { sleep: 50 },
    notify("item/started", { item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "/root/lister" } }),
    { sleep: 50 },
    // A live request after adoption, from the spawned subagent's owned turn: asked as usual.
    child("item/started", { turnId: "kt", item: { type: "commandExecution", id: "cmd2", command: "dir", commandActions: [], cwd: "." } }),
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "kid", turnId: "kt", itemId: "cmd2", command: "dir" }, background: true } },
    { sleep: 300 },
    child("turn/completed", { turn: { id: "kt", status: "completed", items: [], error: null } }),
    { complete: "completed" },
  ]] })
  const seen: ApprovalInput[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir,
    paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => { seen.push(input) },
    heldRequestMs: 250,
  })
  try {
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("list", "u1"))).stream)
    expect(seen.map((input) => input.resources)).toEqual([["ls"], ["dir"]])
    expect(seen[0]).toMatchObject({ action: "codex.execute", sessionID: "chat" })
    const decisions = (await fixture.log()).filter((message) => message.result?.decision).map((message) => message.result.decision)
    // The subagent's requests were accepted; the foreign ones (held, live, same-root) and the stranger's cancelled.
    expect(decisions.sort()).toEqual(["accept", "accept", "cancel", "cancel", "cancel", "cancel"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("native command, stdin, network and permissions use separate rules and scope grants to the turn", async () => {
  const request = (method: string, params: object) => ({ request: { method, params: { threadId: "$THREAD", turnId: "$TURN", ...params } } })
  const permissions = { fileSystem: { read: null, write: ["workspace/out"] }, network: { enabled: true } }
  const command = "echo example"
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: { type: "commandExecution", id: "cmd", command, cwd: "workspace", status: "inProgress" } }),
    request("item/commandExecution/requestApproval", { itemId: "cmd" }),
    request("item/commandExecution/requestApproval", { itemId: "cmd", kind: "writeStdin" }),
    request("item/commandExecution/requestApproval", { itemId: "cmd", networkApprovalContext: { host: "example.com", protocol: "https" } }),
    request("item/permissions/requestApproval", { itemId: "perm", permissions }),
    request("mcpServer/elicitation/request", { serverName: "example", mode: "url", url: "https://example.com", message: "Open URL" }),
    { complete: "completed" },
  ]] })
  const seen: ApprovalInput[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => {
      seen.push(input)
      if (input.action === "codex.stdin") throw { _tag: "Tool.Error" }
    },
  })
  try {
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("approve", "u1"))).stream)
    expect(seen.map((input) => input.action)).toEqual([
      "codex.execute", "codex.stdin", "codex.network", "codex.permissions", "codex.network", "codex.mcp",
    ])
    expect(seen[2].save).toEqual(["example.com"])
    expect(seen[4].save).toBeUndefined()
    const responses = (await fixture.log()).filter((message) => message.result)
    expect(responses.map((message) => message.result)).toEqual([
      { decision: "accept" }, { decision: "decline" }, { decision: "accept" }, { permissions, scope: "turn" },
      { action: "accept", content: null, _meta: null },
    ])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("interrupt withdraws pending OpenCode approval and sends a cancellation only once", async () => {
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: { type: "commandExecution", id: "cmd", command: "echo example", cwd: "workspace" } }),
    { request: { method: "item/commandExecution/requestApproval", params: { threadId: "$THREAD", turnId: "$TURN", itemId: "cmd" } } },
    { waitInterrupt: true },
    { complete: "interrupted" },
  ]] })
  const asked = Promise.withResolvers<string>()
  const pending = Promise.withResolvers<void>()
  const withdrawn: string[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => {
      asked.resolve(input.metadata.codexApprovalId as string)
      return pending.promise
    },
    cancelPermission: async (_, id) => { withdrawn.push(id) },
  })
  try {
    const run = drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("stop", "u1"))).stream)
    const approvalId = await asked.promise
    bridge.interruptSession("chat")
    pending.resolve()
    await run
    expect(withdrawn).toEqual([approvalId])
    expect((await fixture.log()).filter((message) => message.result).map((message) => message.result)).toEqual([{ decision: "cancel" }])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("resuming a thread continued elsewhere reports local progress without replaying it", async () => {
  const fixture = await serverFixture({ handlers: {
    "thread/resume": { result: { thread: { id: "$THREAD" }, initialTurnsPage: { data: [{ id: "external-turn" }] } } },
  } })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  const model = bridge.model(fixture.profile, "gpt-test")
  try {
    await drain((await model.doStream(call("initial", "u1"))).stream)
    await fixture.manager.stop(fixture.profile.id)
    const result = await drain((await model.doStream(call("continued", "u2"))).stream)
    expect(result.some((part) => part.type === "reasoning-delta" && part.delta.includes("Continued in Codex"))).toBe(true)
    expect((await fixture.log()).filter((message) => message.method === "turn/start")).toHaveLength(2)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a native writer lock yields a local status and never starts a replacement thread", async () => {
  const fixture = await serverFixture({ handlers: {
    "thread/resume": { error: { code: -32600, message: "Failed to acquire thread-writer-lock" } },
  } })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  const model = bridge.model(fixture.profile, "gpt-test")
  try {
    await drain((await model.doStream(call("initial", "u1"))).stream)
    await fixture.manager.stop(fixture.profile.id)
    const result = await drain((await model.doStream(call("continue", "u2"))).stream)
    expect(result.some((part) => part.type === "text-delta" && part.delta.includes("another Codex process"))).toBe(true)
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "thread/start")).toHaveLength(1)
    expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a turn that ignores interrupt is abandoned locally without killing other chats on the shared server", async () => {
  const fixture = await serverFixture({ turns: [[{ sleep: 20_000 }], [{ sleep: 1_500 }, delta("B done"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, interruptTimeoutMs: 300,
    selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const abort = new AbortController()
    const a = drain((await model.doStream({ ...call("A", "a1", "chat-a"), abortSignal: abort.signal })).stream)
    await sleep(300)
    const b = drain((await model.doStream(call("B", "b1", "chat-b"))).stream)
    await sleep(300)
    abort.abort()
    const partsA = await a
    expect(partsA.some((part) => part.type === "error" && String(part.error).includes("did not stop the turn in time"))).toBe(true)
    const partsB = await b
    expect(partsB.filter((part) => part.type === "error")).toEqual([])
    expect(partsB.some((part) => part.type === "text-delta" && part.delta === "B done")).toBe(true)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
}, 15_000)

test("an abandoned turn stops the server only when no other chat uses it", async () => {
  const fixture = await serverFixture({ turns: [[{ sleep: 20_000 }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, interruptTimeoutMs: 300,
    selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const exited = new Promise<void>((resolve) => fixture.manager.subscribe({ exit: () => resolve() }))
    const abort = new AbortController()
    const parts = drain((await bridge.model(fixture.profile, "gpt-test").doStream({ ...call("A", "a1", "chat-a"), abortSignal: abort.signal })).stream)
    await sleep(300)
    abort.abort()
    await parts
    await exited
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
}, 15_000)

test("terminal quota errors stop once, guard new requests and permit the same message after recovery", async () => {
  const error = { message: "Quota unavailable", codexErrorInfo: "usageLimitExceeded" }
  const fixture = await serverFixture({ turns: [
    [notify("error", { error, willRetry: false }), { complete: "failed", error }],
    [{ complete: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "other" } }],
    [delta("retry ok"), { complete: "completed" }],
  ] })
  let recovered = false
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    usage: () => ({
      profileId: fixture.profile.id, fetchedAt: Date.now() + (recovered ? 1000 : -1000),
      primary: { usedPercent: recovered ? 1 : 100, resetsAt: Math.floor(Date.now() / 1000) + 3600, windowMinutes: 300 },
      secondary: null, planType: null, credits: null, limitReached: null, resetCredits: 0, error: null,
    }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const run = async () => drain((await model.doStream(call("hi", "u1"))).stream)
    for (let i = 0; i < 2; i++) {
      const parts = await run()
      expect(parts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(parts.some((p) => p.type === "text-delta" && p.delta.includes("Quota unavailable"))).toBe(i === 0)
      expect(parts.filter((p) => p.type === "text-delta" && p.delta.includes("Quota resets"))).toHaveLength(1)
      expect(parts.at(-1)).toMatchObject({ finishReason: { unified: "stop", raw: "rate_limited" } })
    }
    expect((await fixture.log()).filter((m) => m.method === "turn/start")).toHaveLength(1)
    recovered = true
    expect((await run()).at(-1)).toMatchObject({ finishReason: { raw: "rate_limited" } })
    bridge.clearQuota(fixture.profile.id)
    expect((await run()).some((p) => p.type === "text-delta" && p.delta === "retry ok")).toBe(true)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("retrying the same user message after a failed or interrupted turn starts a new turn", async () => {
  const fixture = await serverFixture({ turns: [
    [{ complete: "failed", error: { message: "boom", codexErrorInfo: "other" } }],
    [{ complete: "interrupted" }],
    [delta("retry ok"), { complete: "completed" }],
  ] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("hi", "u1"))).stream)
    await drain((await model.doStream(call("hi", "u1"))).stream)
    const third = await drain((await model.doStream(call("hi", "u1"))).stream)
    expect(third.some((part) => part.type === "text-delta" && part.delta === "retry ok")).toBe(true)
    // Once completed, the same message is not sent again.
    await drain((await model.doStream(call("hi", "u1"))).stream)
    expect((await fixture.log()).filter((message) => message.method === "turn/start")).toHaveLength(3)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("an MCP approval form with no fields is accepted once codex.mcp is granted; other modes stay declined", async () => {
  const elicit = (params: object) => ({ request: { method: "mcpServer/elicitation/request", params: { threadId: "$THREAD", turnId: "$TURN", serverName: "github", _meta: null, ...params } } })
  const emptySchema = { type: "object", properties: {} }
  const fixture = await serverFixture({ turns: [[
    elicit({ mode: "form", message: "Allow github.create_issue?", requestedSchema: emptySchema }),
    elicit({ mode: "openai/userVerification", title: "Verify", description: "Verify", challenge: "x" }),
    elicit({ mode: "something-new", message: "?", requestedSchema: emptySchema }),
    elicit({ mode: "form", message: "Denied one", requestedSchema: emptySchema }),
    { complete: "completed" },
  ]] })
  const seen: string[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => {
      seen.push(input.action)
      if (input.metadata.message === "Denied one") throw { _tag: "Tool.Error" }
    },
  })
  try {
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("mcp", "u1"))).stream)
    expect(seen).toEqual(["codex.mcp", "codex.mcp", "codex.mcp", "codex.mcp"])
    const responses = (await fixture.log()).filter((message) => message.result).map((message) => message.result)
    expect(responses).toEqual([
      { action: "accept", content: {}, _meta: null },
      { action: "decline", content: null, _meta: null },
      { action: "decline", content: null, _meta: null },
      { action: "decline", content: null, _meta: null },
    ])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Fast off sends a null service tier (clear), never a made-up tier id", async () => {
  const fixture = await serverFixture({})
  let fast = false
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("one", "u1"))).stream)
    fast = true
    await drain((await model.doStream(call("two", "u2"))).stream)
    fast = false
    await drain((await model.doStream(call("three", "u3"))).stream)
    const log = await fixture.log()
    expect(log.find((message) => message.method === "thread/start")?.params.serviceTier).toBeNull()
    expect(log.filter((message) => message.method === "turn/start").map((message) => message.params.serviceTier)).toEqual([undefined, "priority", null])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Ask is workspace-write + untrusted on thread start, resume and every switch to it, and sends nothing while it stays", async () => {
  const fixture = await serverFixture({})
  let mode: ApprovalMode = "ask"
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, mode }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("one", "u1"))).stream)
    await drain((await model.doStream(call("two", "u2"))).stream)
    await fixture.manager.stop(fixture.profile.id)
    await drain((await model.doStream(call("three", "u3"))).stream)
    for (const [index, choice] of (["auto", "ask", "plan", "ask", "full-access", "ask"] as const).entries()) {
      mode = choice
      await drain((await model.doStream(call(choice, `m${index}`))).stream)
    }
    const log = await fixture.log()
    const ask = { sandbox: "workspace-write", approvalPolicy: "untrusted", approvalsReviewer: "user" }
    expect(log.find((message) => message.method === "thread/start")?.params).toMatchObject(ask)
    expect(log.find((message) => message.method === "thread/resume")?.params).toMatchObject({ ...ask, threadId: "thread-1" })
    const askTurn = { sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false }, approvalPolicy: "untrusted", approvalsReviewer: "user" }
    const turns = log.filter((message) => message.method === "turn/start").map((message) => message.params)
    expect(turns.slice(0, 3).map((turn) => [turn.sandboxPolicy, turn.approvalPolicy])).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]])
    expect(turns[3]).toMatchObject({ sandboxPolicy: { type: "workspaceWrite" }, approvalPolicy: "on-request" })
    expect(turns[4]).toMatchObject(askTurn)
    expect(turns[5]).toMatchObject({ sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request" })
    expect(turns[6]).toMatchObject(askTurn)
    expect(turns[7]).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" })
    expect(turns[8]).toMatchObject(askTurn)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("without a ready Windows sandbox, Ask stays read-only and Ask and Plan approve every untrusted command; readiness changes are applied per turn", async () => {
  const fixture = await serverFixture({})
  let mode: ApprovalMode = "ask"
  let sandboxReady = false
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, mode, sandboxReady }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("one", "u1"))).stream)
    sandboxReady = true
    await drain((await model.doStream(call("two", "u2"))).stream)
    sandboxReady = false
    mode = "plan"
    await drain((await model.doStream(call("three", "u3"))).stream)
    mode = "full-access"
    await drain((await model.doStream(call("four", "u4"))).stream)
    mode = "ask"
    await drain((await model.doStream(call("five", "u5"))).stream)
    const log = await fixture.log()
    expect(log.find((message) => message.method === "thread/start")?.params).toMatchObject({ sandbox: "read-only", approvalPolicy: "untrusted" })
    const turns = log.filter((message) => message.method === "turn/start").map((message) => message.params)
    expect(turns.map((turn) => turn.approvalPolicy)).toEqual([undefined, "untrusted", "untrusted", "never", "untrusted"])
    expect(turns.map((turn) => turn.sandboxPolicy?.type)).toEqual([undefined, "workspaceWrite", "readOnly", "dangerFullAccess", "readOnly"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a turn lost to a server crash is not reported as continued elsewhere on resume", async () => {
  const fixture = await serverFixture({
    turns: [[delta("partial"), { exit: 1 }]],
    handlers: { "thread/resume": { result: { thread: { id: "$THREAD" }, initialTurnsPage: { data: [{ id: "turn-1" }] } } } },
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const crashed = await drain((await model.doStream(call("one", "u1"))).stream)
    expect(crashed.some((part) => part.type === "error")).toBe(true)
    const next = await drain((await model.doStream(call("two", "u2"))).stream)
    expect(next.some((part) => part.type === "reasoning-delta" && part.delta.includes("Continued in Codex"))).toBe(false)
    expect((await fixture.log()).filter((message) => message.method === "thread/resume")).toHaveLength(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a Codex error notification is redacted and the failed turn does not add a second error", async () => {
  const secret = "sk-abcdefghijklmnopqrstuvwxyz123456"
  const fixture = await serverFixture({ turns: [[
    notify("error", { error: { message: `upstream rejected key ${secret}` }, willRetry: false }),
    { complete: "failed", error: { message: `upstream rejected key ${secret}`, codexErrorInfo: "other" } },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const parts = await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("go", "u1"))).stream)
    const errors = parts.filter((part) => part.type === "error").map((part) => String((part as { error: unknown }).error))
    expect(errors).toHaveLength(1)
    expect(errors[0]).not.toContain(secret)
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("switching to Auto keeps the user's workspace-write settings from their config", async () => {
  // Absolute on every platform; the scenario is written before fixture.dir exists.
  const extra = join(tmpdir(), "codex-extra-root")
  const fixture = await serverFixture({ handlers: {
    "config/read": { result: { config: { sandbox_workspace_write: {
      writable_roots: [extra], network_access: true, exclude_tmpdir_env_var: true, exclude_slash_tmp: false,
    } } } },
  } })
  let mode: ApprovalMode = "ask"
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, mode }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("one", "u1"))).stream)
    mode = "auto"
    await drain((await model.doStream(call("two", "u2"))).stream)
    await drain((await model.doStream(call("three", "u3"))).stream)
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "turn/start").map((message) => message.params.sandboxPolicy)).toEqual([
      undefined,
      { type: "workspaceWrite", writableRoots: [extra], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: false },
      undefined,
    ])
    expect(log.filter((message) => message.method === "config/read").map((message) => message.params)).toEqual([{ includeLayers: false, cwd: fixture.dir }])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a cold compaction fails as soon as the app-server exits instead of waiting for the timeout", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, steps: [{ sleep: 50 }, { exit: 1 }] } },
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("hi", "u1"))).stream)
    await fixture.manager.stop(fixture.profile.id)
    const started = Date.now()
    const outcome = await bridge.compact(fixture.profile, "chat", 5_000).then(() => new Error("resolved"), (e: Error) => e)
    expect(outcome.message).toMatch(/exited during the compaction/)
    expect(Date.now() - started).toBeLessThan(3_000)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a chat compacts once at a time, and a turn sent meanwhile waits for the compaction", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, steps: [{ sleep: 300 }, { notify: { method: "thread/compacted", params: { threadId: "$THREAD", turnId: "t" } } }] } },
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("hi", "u1"))).stream)
    const order: string[] = []
    const compaction = bridge.compact(fixture.profile, "chat").then(() => order.push("compacted"))
    const second = await bridge.compact(fixture.profile, "chat").then(() => new Error("resolved"), (e: Error) => e)
    expect(second.message).toMatch(/already being compacted/)
    const turn = drain((await model.doStream(call("next", "u2"))).stream).then(() => order.push("turn"))
    await Promise.all([compaction, turn])
    expect(order).toEqual(["compacted", "turn"])
    expect((await fixture.log()).filter((m) => m.method === "thread/compact/start")).toHaveLength(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("compact runs thread/compact/start on the live thread, or resumes and unsubscribes a cold one", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, steps: [{ notify: { method: "thread/compacted", params: { threadId: "$THREAD", turnId: "t" } } }] } },
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, effort: "low", fast: false, mode: "auto" }),
  })
  try {
    const nothing = await bridge.compact(fixture.profile, "chat").then(() => new Error("resolved"), (e: Error) => e)
    expect(nothing.message).toMatch(/no Codex thread/)
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("hi", "u1"))).stream)
    await bridge.compact(fixture.profile, "chat")
    let log = await fixture.log()
    const threadId = log.find((m) => m.method === "thread/start")?.result?.thread?.id ?? log.find((m) => m.method === "turn/start")?.params.threadId
    expect(log.filter((m) => m.method === "thread/compact/start").map((m) => m.params)).toEqual([{ threadId }])
    expect(log.some((m) => m.method === "thread/resume")).toBe(false)

    await fixture.manager.stop(fixture.profile.id)
    await bridge.compact(fixture.profile, "chat")
    log = await fixture.log()
    const methods = log.map((m) => m.method).filter((m) => typeof m === "string" && m.startsWith("thread/"))
    expect(methods.slice(-3)).toEqual(["thread/resume", "thread/compact/start", "thread/unsubscribe"])
    expect(log.filter((m) => m.method === "thread/compact/start").at(-1)?.params).toEqual({ threadId })
    expect(log.filter((m) => m.method === "thread/resume").at(-1)?.params).toEqual({ threadId, excludeTurns: true, approvalsReviewer: "user" })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Codex's own compaction threshold sits just above OpenCode's default trigger, on thread start and resume", async () => {
  // OpenCode's default trigger is the window less 15%, or less 16k when that is more and the window
  // is at least 32k; Codex's is 2% of the window above it.
  expect(autoCompactLimit(26_000)).toBe(26_000 - 3_900 + 520)
  expect(autoCompactLimit(40_000)).toBe(40_000 - 16_000 + 800)
  expect(autoCompactLimit(258_400)).toBe(258_400 - 38_760 + 5_168)
  expect(autoCompactLimit(16_000)).toBe(16_000 - 2_400 + 320)
  expect(autoCompactLimit(0)).toBeUndefined()
  expect(autoCompactLimit(undefined)).toBeUndefined()
  const fixture = await serverFixture({})
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false, contextWindow: 26_000 }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("first", "u1"))).stream)
    await fixture.manager.stop(fixture.profile.id)
    await drain((await model.doStream(call("second", "u2"))).stream)
    const log = await fixture.log()
    for (const method of ["thread/start", "thread/resume"]) {
      expect(log.find((message) => message.method === method)?.params.config).toMatchObject({ model_auto_compact_token_limit: 22_620 })
    }
    expect(log.filter((message) => message.method === "turn/start").every((message) => !("config" in message.params))).toBe(true)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

describe("a message steered into a running turn is shown in place, and its request continues the same turn", () => {
  const texts = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)
  const readUntil = async (reader: ReadableStreamDefaultReader<LanguageModelV3StreamPart>, done: (part: LanguageModelV3StreamPart) => boolean) => {
    const parts: LanguageModelV3StreamPart[] = []
    while (true) {
      const { value, done: ended } = await reader.read()
      if (ended) return parts
      parts.push(value)
      if (done(value)) return parts
    }
  }
  // OpenCode's next request after the step ends: the steered message is its last user message.
  // As OpenCode sends it: every user message carries its ID (inbox-1, inbox-2, ... for the steered).
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  const delivered = (id: string, ...steered: string[]): LanguageModelV3CallOptions => {
    const base = call("start", "u1")
    return {
      ...base,
      headers: { ...base.headers, "x-opencode-user-message-id": id },
      prompt: [
        ...base.prompt.slice(0, -1), user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "before" }] },
        ...steered.map((text, index) => user(text, `inbox-${index + 1}`)),
      ],
    }
  }
  const setup = async (scenario: unknown) => {
    const fixture = await serverFixture(scenario)
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    })
    return { fixture, bridge, model: bridge.model(fixture.profile, "gpt-test") }
  }

  test("the step ends when Codex takes the message, and the follow-up request streams the rest of the turn", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[delta("before"), { sleep: 300 }, delta("after"), { complete: "completed" }]] })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      const first = await readUntil(reader, (part) => part.type === "text-delta")
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      first.push(...await readUntil(reader, () => false))
      expect(texts(first)).toEqual(["before"])
      expect(first.some((part) => part.type === "tool-call")).toBe(false)
      expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steer" } })
      const rest = await drain((await model.doStream(delivered("inbox-1", "also this"))).stream)
      expect(texts(rest)).toEqual(["after"])
      expect(rest.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      const log = await fixture.log()
      expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
      expect(log.filter((message) => message.method === "turn/steer").map((message) => message.params.clientUserMessageId)).toEqual(["inbox-1"])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("several steers in a row: one OpenCode hasn't delivered yet ends the next step too", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[delta("before"), { sleep: 500 }, delta("after"), { sleep: 200 }, delta("end"), { complete: "completed" }]] })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      await readUntil(reader, (part) => part.type === "text-delta")
      expect(await bridge.steerSession("chat", "inbox-1", "first")).toBe(true)
      await readUntil(reader, () => false)
      // Taken by Codex after the step ended, before OpenCode's next request.
      expect(await bridge.steerSession("chat", "inbox-2", "second")).toBe(true)
      // Not before it showed something: OpenCode asks the model again after an empty step.
      const middle = await drain((await model.doStream(delivered("inbox-1", "first"))).stream)
      expect(texts(middle)).toEqual(["after"])
      expect(middle.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steer" } })
      const rest = await drain((await model.doStream(delivered("inbox-2", "first", "second"))).stream)
      expect(texts(rest)).toEqual(["end"])
      expect(rest.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      expect((await fixture.log()).filter((message) => message.method === "turn/steer")).toHaveLength(2)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a message with files (only OpenCode can hand it over) ends the step once it showed something, and is steered into the same turn", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[{ sleep: 150 }, delta("before"), { sleep: 400 }, delta("after"), { complete: "completed" }]], steers: [[]] })
    try {
      const reading = drain((await model.doStream(call("start", "u1"))).stream)
      await sleep(50)
      bridge.requestDelivery("chat", "u1")
      bridge.requestDelivery("chat", "inbox-1")
      const first = await reading
      expect(texts(first)).toEqual(["before"])
      expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steer" } })
      expect((await fixture.log()).filter((message) => message.method === "turn/steer")).toHaveLength(0)
      // It starts like OpenCode's own note to a silent chat, which Codex never gets.
      const request = delivered("inbox-1", "Your previous response had no visible output. Please redesign the filter")
      ;(request.prompt.at(-1) as any).content.push({ type: "file", mediaType: "image/png", filename: "filter.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" })
      const rest = await drain((await model.doStream(request)).stream)
      expect(texts(rest)).toEqual(["after"])
      const log = await fixture.log()
      expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
      const steers = log.filter((message) => message.method === "turn/steer")
      expect(steers.map((message) => message.params.clientUserMessageId)).toEqual(["inbox-1"])
      expect(JSON.stringify(steers[0].params.input)).toContain("Please redesign the filter")
      expect(steers[0].params.input.some((part: any) => /image/i.test(part.type))).toBe(true)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("messages taken back or queued before their boundary don't end the step", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[{ sleep: 200 }, delta("before"), { sleep: 100 }, delta("after"), { complete: "completed" }]], steers: [[]] })
    try {
      const reading = drain((await model.doStream(call("start", "u1"))).stream)
      await sleep(50)
      bridge.requestDelivery("chat", "inbox-1")
      bridge.cancelDelivery("chat", "inbox-1", false)
      expect(await bridge.steerSession("chat", "inbox-2", "never mind")).toBe(true)
      bridge.cancelDelivery("chat", "inbox-2", true)
      const parts = await reading
      expect(texts(parts)).toEqual(["before", "after"])
      expect(parts.filter((part) => part.type === "finish")).toMatchObject([{ finishReason: { raw: "completed" } }])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("OpenCode's \"no visible output\" message after a hand-over isn't passed on, and the message waiting still gets its boundary", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[delta("before"), { sleep: 300 }, delta("after"), { sleep: 300 }, delta("end"), { complete: "completed" }]] })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      await readUntil(reader, (part) => part.type === "text-delta")
      bridge.requestDelivery("chat", "inbox-1")
      await readUntil(reader, () => false)
      const request = delivered("n1")
      const nudge = user("Your previous response had no visible output. Continue and produce a visible response.", "n1")
      const nudged = await drain((await model.doStream({ ...request, prompt: [...request.prompt, nudge] })).stream)
      expect(texts(nudged)).toEqual(["after"])
      expect(nudged.at(-1)).toMatchObject({ finishReason: { raw: "steer" } })
      const rest = await drain((await model.doStream(delivered("inbox-1", "look"))).stream)
      expect(texts(rest)).toEqual(["end"])
      const log = await fixture.log()
      expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
      expect(log.filter((message) => message.method === "turn/steer").map((message) => message.params.clientUserMessageId)).toEqual(["inbox-1"])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a turn that ends during the hand-over reaches the follow-up request", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[delta("before"), { sleep: 100 }, delta("after"), { complete: "completed" }]] })
    const ended = Promise.withResolvers<void>()
    fixture.manager.subscribe({ notification: (_, __, method) => { if (method === "turn/completed") ended.resolve() } })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      await readUntil(reader, (part) => part.type === "text-delta")
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      await readUntil(reader, () => false)
      await ended.promise
      await sleep(50)
      const rest = await drain((await model.doStream(delivered("inbox-1", "also this"))).stream)
      expect(texts(rest)).toEqual(["after"])
      expect(rest.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a turn that ends during the hand-over with nothing more to say shows nothing, and isn't an empty step for OpenCode", async () => {
    const { fixture, bridge, model } = await setup({ turns: [[delta("before"), { sleep: 100 }, { complete: "completed" }]] })
    const ended = Promise.withResolvers<void>()
    fixture.manager.subscribe({ notification: (_, __, method) => { if (method === "turn/completed") ended.resolve() } })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      await readUntil(reader, (part) => part.type === "text-delta")
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      const first = await readUntil(reader, () => false)
      // The step showed text: a normal "stop" (its footer shows).
      expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "steer" } })
      await ended.promise
      await sleep(50)
      const rest = await drain((await model.doStream(delivered("inbox-1", "also this"))).stream)
      expect(texts(rest)).toEqual([QUIET_TEXT])
      expect(rest.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "completed" } })
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("an interrupt during the hand-over stops the turn, and the next message starts a new one", async () => {
    const { fixture, bridge, model } = await setup({ turns: [
      [delta("before"), { waitInterrupt: true }, { complete: "interrupted" }],
      [delta("next turn"), { complete: "completed" }],
    ] })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      await readUntil(reader, (part) => part.type === "text-delta")
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      await readUntil(reader, () => false)
      bridge.interruptSession("chat")
      const next = await drain((await model.doStream(call("new request", "u2"))).stream)
      expect(texts(next)).toEqual(["next turn"])
      const log = await fixture.log()
      expect(log.filter((message) => message.method === "turn/interrupt")).toHaveLength(1)
      expect(log.filter((message) => message.method === "turn/start")).toHaveLength(2)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})

test("a steer during a native command ends the step only after the command's result, never splitting it", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "ls", commandActions: [], cwd: "." }
  const fixture = await serverFixture({ turns: [[
    delta("before"), notify("item/started", { item: command }), { sleep: 300 },
    notify("item/completed", { item: { ...command, status: "completed", exitCode: 0, aggregatedOutput: "a.txt" } }),
    delta("after"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
    const first: LanguageModelV3StreamPart[] = []
    while (!first.some((part) => part.type === "tool-call")) first.push((await reader.read()).value!)
    // Codex takes the message while the command runs.
    expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      first.push(value)
    }
    expect(first.filter((part) => part.type === "tool-call" || part.type === "tool-result").map((part: any) => [part.type, part.toolCallId]))
      .toEqual([["tool-call", "cmd-1"], ["tool-result", "cmd-1"]])
    expect(first.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["before"])
    const followUp = call("start", "u1")
    followUp.headers = { ...followUp.headers, "x-opencode-user-message-id": "inbox-1" }
    followUp.prompt = [...followUp.prompt, { role: "assistant", content: [{ type: "text", text: "before" }] }, { role: "user", content: [{ type: "text", text: "also this" }] }]
    const rest = await drain((await model.doStream(followUp)).stream)
    expect(rest.some((part) => part.type === "tool-result")).toBe(false)
    expect(rest.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["after"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a command Codex left running in the background doesn't hold a steer's hand-over", async () => {
  const command = { type: "commandExecution", id: "cmd-bg", command: "npm run dev", commandActions: [], cwd: ".", processId: "7", source: "unifiedExecStartup" }
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: command }),
    // The exec yielded: Codex reports the request's usage and samples again while the command runs on.
    usage(100, 5),
    delta("before"), { sleep: 3_000 }, delta("after"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), handOverWaitMs: 2_000,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
    const first: LanguageModelV3StreamPart[] = []
    while (!first.some((part) => part.type === "text-delta")) first.push((await reader.read()).value!)
    const steered = Date.now()
    expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      first.push(value)
    }
    // Ended for the message at once, not after the command or the hand-over's bound.
    expect(Date.now() - steered).toBeLessThan(1_500)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steer" } })
    expect(first.find((part) => part.type === "tool-result")).toMatchObject({ toolCallId: "cmd-bg", isError: false, result: { status: "background" } })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Codex 0.177: a steer ends a running command's wait, and the command shows as running in the background", async () => {
  const command = { type: "commandExecution", id: "cmd-fg", command: "npm test", commandActions: [], cwd: ".", processId: "8", source: "unifiedExecStartup" }
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: command }), { sleep: 400 },
    // The steer ended the wait: Codex reports the request's usage and samples again; the command runs on.
    usage(100, 5), delta("on it"), { sleep: 3_000 }, { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), handOverWaitMs: 2_000,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
    const first: LanguageModelV3StreamPart[] = []
    while (!first.some((part) => part.type === "tool-call")) first.push((await reader.read()).value!)
    const steered = Date.now()
    expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      first.push(value)
    }
    expect(Date.now() - steered).toBeLessThan(1_500)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steer" } })
    expect(first.find((part) => part.type === "tool-result")).toMatchObject({ toolCallId: "cmd-fg", isError: false, result: { status: "background" } })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a steer hand-over gives up after a bound when a native command runs long, and the step streams on", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "sleep", commandActions: [], cwd: "." }
  const fixture = await serverFixture({ turns: [[
    delta("before"), notify("item/started", { item: command }), { sleep: 300 },
    notify("item/completed", { item: { ...command, status: "completed", exitCode: 0, aggregatedOutput: "" } }),
    delta("after"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), handOverWaitMs: 50,
  })
  try {
    const reader = (await bridge.model(fixture.profile, "gpt-test").doStream(call("start", "u1"))).stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    while (!parts.some((part) => part.type === "tool-call")) parts.push((await reader.read()).value!)
    expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      parts.push(value)
    }
    // Codex has the message; the step wasn't cut at the command's end once the wait was over.
    expect(parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["before", "after"])
    expect(parts.filter((part) => part.type === "finish")).toHaveLength(1)
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    expect((parts.at(-1) as any).finishReason.raw).not.toBe("steer")
    expect((await fixture.log()).filter((message) => message.method === "turn/steer")).toHaveLength(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a message delivered with a steered one, but not steered itself (it has an attachment), still reaches Codex", async () => {
  const fixture = await serverFixture({ turns: [[delta("before"), { sleep: 300 }, delta("after"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
    while ((await reader.read()).value?.type !== "text-delta") {}
    // Only the text-only steer goes through the inbox hook; OpenCode delivers both at the boundary.
    expect(await bridge.steerSession("chat", "inbox-1", "plain")).toBe(true)
    while (!(await reader.read()).done) {}
    const followUp = call("start", "u1")
    followUp.headers = { ...followUp.headers, "x-opencode-user-message-id": "inbox-2" }
    followUp.prompt = [
      ...followUp.prompt.slice(0, -1), user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "before" }] },
      user("plain", "inbox-1"),
      // A real attachment: OpenCode's inbox hook doesn't steer it, it comes with the next request.
      { ...user("with attachment", "inbox-2"), content: [
        { type: "text", text: "with attachment" },
        { type: "file", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mediaType: "image/png", filename: "shot.png" },
      ] },
    ]
    const rest = await drain((await model.doStream(followUp)).stream)
    expect(rest.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["after"])
    const steers = (await fixture.log()).filter((message) => message.method === "turn/steer").map((message) => message.params)
    expect(steers.map((params) => [params.clientUserMessageId, params.input[0].text])).toEqual([["inbox-1", "plain"], ["inbox-2", "with attachment"]])
    const image: { type: string; path: string } = steers[1].input[1]
    expect(image.type).toBe("localImage")
    expect(image.path).toEndWith("shot.png")
    expect([...await readFile(image.path)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a compaction Codex reports done just past its deadline counts, and the chat waits for it", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, steps: [{ sleep: 400 }, { notify: { method: "thread/compacted", params: { threadId: "$THREAD", turnId: "t" } } }] } },
  })
  const seen: string[] = []
  fixture.manager.subscribe({
    notification: (_, __, method) => { if (method === "thread/compacted" || method === "turn/started") seen.push(method) },
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), compactionStopMs: 2_000,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("hi", "u1"))).stream)
    seen.length = 0
    const compaction = bridge.compact(fixture.profile, "chat", 50)
    // A turn sent meanwhile waits for the compaction's end.
    const turn = drain((await model.doStream(call("next", "u2"))).stream)
    await compaction
    await turn
    expect(seen).toEqual(["thread/compacted", "turn/started"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a compaction past its deadline is interrupted, and the chat goes on once Codex confirms the stop", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, turn: true, steps: [{ waitInterrupt: true }, { complete: "interrupted" }] } },
    turns: [[delta("first"), { complete: "completed" }], [delta("next"), { complete: "completed" }]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), compactionStopMs: 1_000,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("hi", "u1"))).stream)
    const outcome = await bridge.compact(fixture.profile, "chat", 50).then(() => new Error("resolved"), (e: Error) => e)
    expect(outcome.message).toMatch(/took too long to compact this chat, so the compaction was stopped/)
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "turn/interrupt").map((message) => message.params.turnId)).toEqual(["turn-2"])
    const next = await drain((await model.doStream(call("next", "u2"))).stream)
    expect(next.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["next"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a compaction Codex doesn't confirm stopped fails clearly, holds no turn on the thread, and frees the chat when it ends", async () => {
  const fixture = await serverFixture({
    // Codex ignores the interrupt and only ends the compaction later.
    handlers: { "thread/compact/start": { result: {}, turn: true, steps: [{ sleep: 800 }, { complete: "completed" }] } },
    turns: [[delta("first"), { complete: "completed" }], [delta("later"), { complete: "completed" }]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), compactionStopMs: 100,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("hi", "u1"))).stream)
    const started = Date.now()
    const outcome = await bridge.compact(fixture.profile, "chat", 50).then(() => new Error("resolved"), (e: Error) => e)
    expect(outcome.message).toMatch(/didn't stop a compaction of this chat/)
    expect(Date.now() - started).toBeLessThan(700)
    const refused = await drain((await model.doStream(call("next", "u2"))).stream)
    expect(refused.find((part) => part.type === "error")).toMatchObject({ error: { message: expect.stringMatching(/didn't stop a compaction/) } })
    expect((await fixture.log()).filter((message) => message.method === "turn/start")).toHaveLength(1)
    // Codex ends the compaction: the chat takes turns again.
    await sleep(900)
    const later = await drain((await model.doStream(call("again", "u3"))).stream)
    expect(later.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["later"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a compaction whose start Codex never answers is watched by the same deadline", async () => {
  for (const [steps, outcome] of [
    // Codex compacts without answering the request: stopped at the deadline.
    [[{ waitInterrupt: true }, { complete: "interrupted" }], /so the compaction was stopped/],
    // Nothing comes back at all: the thread's state is unknown, so it takes no turn.
    [[{ sleep: 3_000 }], /Reset the chat/],
  ] as const) {
    const fixture = await serverFixture({
      handlers: { "thread/compact/start": { reply: false, turn: true, steps } },
      turns: [[delta("first"), { complete: "completed" }], [delta("next"), { complete: "completed" }]],
    })
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), compactionStopMs: 300,
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      await drain((await model.doStream(call("hi", "u1"))).stream)
      const error = await bridge.compact(fixture.profile, "chat", 100).then(() => new Error("resolved"), (e: Error) => e)
      expect(error.message).toMatch(outcome)
      const next = await drain((await model.doStream(call("next", "u2"))).stream)
      const started = (await fixture.log()).filter((message) => message.method === "turn/start")
      expect(started).toHaveLength(outcome.source.includes("Reset") ? 1 : 2)
      if (outcome.source.includes("Reset")) expect(next.some((part) => part.type === "error")).toBe(true)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }
})

test("a compaction ends with its own turn, not with a late end of another turn", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, turn: true, steps: [
      notify("turn/completed", { turn: { id: "turn-old", status: "interrupted", error: null, items: [] } }),
      { sleep: 200 }, notify("thread/compacted", { turnId: "$TURN" }), { complete: "completed" },
    ] } },
  })
  const seen: string[] = []
  fixture.manager.subscribe({ notification: (_, __, method) => { if (method === "thread/compacted") seen.push(method) } })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("hi", "u1"))).stream)
    await bridge.compact(fixture.profile, "chat")
    expect(seen).toEqual(["thread/compacted"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Reset moves a chat whose Codex thread has an unconfirmed compaction to a new thread at once", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, turn: true, steps: [{ sleep: 3_000 }, { complete: "completed" }] } },
    turns: [[delta("first"), { complete: "completed" }], [delta("fresh"), { complete: "completed" }]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), compactionStopMs: 100,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(call("hi", "u1"))).stream)
    await bridge.compact(fixture.profile, "chat", 50).catch(() => {})
    const refused = await drain((await model.doStream(call("next", "u2"))).stream)
    expect(refused.find((part) => part.type === "error")).toMatchObject({ error: { message: expect.stringMatching(/Reset the chat/) } })
    // The old thread's compaction still runs; Reset leaves that thread behind.
    await bridge.forget(fixture.profile.id, "chat")
    const fresh = await drain((await model.doStream(call("again", "u3"))).stream)
    expect(fresh.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["fresh"])
    const turns = (await fixture.log()).filter((message) => message.method === "turn/start").map((message) => message.params.threadId)
    expect(turns).toHaveLength(2)
    expect(turns[1]).not.toBe(turns[0])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a step ended for a steer that no request comes back for stops the turn after a bound", async () => {
  const fixture = await serverFixture({ turns: [
    [delta("before"), { waitInterrupt: true }, { complete: "interrupted" }],
    [delta("next turn"), { complete: "completed" }],
  ] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), toolTimeoutMs: 200,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
    while ((await reader.read()).value?.type !== "text-delta") {}
    expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
    while (!(await reader.read()).done) {}
    // OpenCode treats the step as the end of its run and sends nothing more.
    const started = Date.now()
    while (!(await fixture.log()).some((message) => message.method === "turn/interrupt")) {
      if (Date.now() - started > 3_000) throw new Error("the detached turn was never stopped")
      await sleep(20)
    }
    const next = await drain((await model.doStream(call("new request", "u2"))).stream)
    expect(next.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["next turn"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

describe("commands Codex keeps running in the background", () => {
  const command = {
    type: "commandExecution", id: "cmd-bg", command: String.raw`"C:\Program Files\PowerShell\pwsh.exe" -Command 'npm run dev'`,
    commandActions: [], cwd: ".", processId: "4242", source: "unifiedExecStartup", status: "inProgress",
  }
  const ended = notify("item/completed", { item: { ...command, status: "failed", exitCode: -1 } })
  const setup = async (scenario: unknown, checks: { commandCheckMs?: number; commandGraceMs?: number } = {}) => {
    const fixture = await serverFixture(scenario, 300)
    const events: any[][] = []
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), ...checks,
      onActivity: (_profileId, _sessionId, items) => events.push([...items]),
    })
    let exited = false
    fixture.manager.subscribe({ exit: () => { exited = true } })
    return { fixture, bridge, events, exited: () => exited }
  }

  test("one still running when the turn ends keeps its app-server, shows in Running now and can be stopped", async () => {
    const { fixture, bridge, events, exited } = await setup({
      turns: [[notify("item/started", { item: command }), delta("started"), { complete: "completed" }]],
      handlers: { "thread/backgroundTerminals/terminate": { result: { terminated: true }, steps: [ended] } },
    })
    try {
      await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("start the dev server", "u1"))).stream)
      const running = bridge.getActivity(fixture.profile.id, "chat")
      expect(running).toEqual([expect.objectContaining({ kind: "command", label: "npm run dev", tools: 0 })])
      expect(events.at(-1)).toEqual(running)
      // Past the server's idle time: the command's process would die with it.
      await sleep(700)
      expect(exited()).toBe(false)
      expect(await bridge.stopCommand(fixture.profile.id, "chat", running[0].id)).toBe(true)
      expect((await fixture.log()).find((message) => message.method === "thread/backgroundTerminals/terminate")?.params)
        .toEqual({ threadId: "thread-1", processId: "4242" })
      const start = Date.now()
      while (bridge.getActivity(fixture.profile.id, "chat").length && Date.now() - start < 3_000) await sleep(20)
      expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
      expect(events.at(-1)).toEqual([])
      // Nothing runs any more: the idle stop goes ahead.
      while (!exited() && Date.now() - start < 3_000) await sleep(20)
      expect(exited()).toBe(true)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  describe("a subagent's", () => {
    const kid = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "kid", ...params } } })
    const spawn = notify("item/started", { item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "helper" } })
    const kidWork = [
      kid("turn/started", { turn: { id: "k1", rootTurnId: "$TURN", status: "inProgress", items: [] } }),
      kid("item/started", { turnId: "k1", item: { ...command, id: "kid-cmd", processId: "88", command: "pytest -x" } }),
      kid("turn/completed", { turn: { id: "k1", rootTurnId: "$TURN", status: "completed", items: [], error: null } }),
    ]
    const orders: Record<string, unknown[]> = {
      "commands are tracked like the chat's own, labelled with it, and Stop ends them on its thread": [spawn, ...kidWork],
      "commands are tracked when its events come before the item that names it": [...kidWork, { sleep: 50 }, spawn],
    }
    for (const [name, steps] of Object.entries(orders)) {
      test(name, async () => {
        const { fixture, bridge, exited } = await setup({
          turns: [[...steps, { complete: "completed" }]],
          handlers: { "thread/backgroundTerminals/terminate": { result: { terminated: true }, steps: [notify("item/completed", { item: { ...command, id: "kid-cmd", status: "failed", exitCode: -1 } })] } },
        })
        try {
          await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("spawn a tester", "u1"))).stream)
          const running = bridge.getActivity(fixture.profile.id, "chat")
          expect(running).toEqual([expect.objectContaining({ id: "kid:kid-cmd", kind: "command", label: "pytest -x", agent: "helper" })])
          // Its app-server outlives its idle time while the subagent's command runs.
          await sleep(700)
          expect(exited()).toBe(false)
          expect(await bridge.stopCommand(fixture.profile.id, "chat", "kid:kid-cmd")).toBe(true)
          expect((await fixture.log()).find((message) => message.method === "thread/backgroundTerminals/terminate")?.params)
            .toEqual({ threadId: "kid", processId: "88" })
          const start = Date.now()
          while (bridge.getActivity(fixture.profile.id, "chat").length && Date.now() - start < 3_000) await sleep(20)
          expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
        } finally {
          await bridge.dispose()
          await fixture.dispose()
        }
      })
    }

    test("commands in a thread an agent call only names are not the chat's", async () => {
      const { fixture, bridge } = await setup({
        turns: [[
          notify("item/completed", { item: { type: "collabAgentToolCall", id: "si", tool: "sendInput", status: "completed", receiverThreadIds: ["kid"], agentsStates: {} } }),
          ...kidWork, { complete: "completed" },
        ]],
      })
      try {
        await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("poke another thread", "u1"))).stream)
        expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
      } finally {
        await bridge.dispose()
        await fixture.dispose()
      }
    })
  })

  test("its end after the turn releases the app-server; Codex's list drops one whose end never came", async () => {
    const { fixture, bridge, exited } = await setup({
      turns: [[notify("item/started", { item: command }), notify("item/started", { item: { ...command, id: "cmd-lost", processId: "77" } }),
        { complete: "completed" }, { sleep: 600 }, ended]],
      handlers: { "thread/backgroundTerminals/list": { result: { data: [{ itemId: "cmd-bg", processId: "4242", command: "npm run dev" }], nextCursor: null } } },
    }, { commandCheckMs: 100, commandGraceMs: 150 })
    try {
      await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("start", "u1"))).stream)
      // Both are too new to be dropped by the turn's-end check.
      expect(bridge.getActivity(fixture.profile.id, "chat").map((item) => item.id)).toEqual(["thread-1:cmd-bg", "thread-1:cmd-lost"])
      // Codex no longer runs cmd-lost (no end reported): a later check drops it.
      const start = Date.now()
      while (bridge.getActivity(fixture.profile.id, "chat").length > 1 && Date.now() - start < 3_000) await sleep(20)
      expect(bridge.getActivity(fixture.profile.id, "chat").map((item) => item.id)).toEqual(["thread-1:cmd-bg"])
      expect(exited()).toBe(false)
      // cmd-bg's end comes after the turn: nothing runs, the idle stop goes ahead.
      while (!exited() && Date.now() - start < 3_000) await sleep(20)
      expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
      expect(exited()).toBe(true)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})

describe("side questions (/btw) are answered beside the conversation", () => {
  const sample = (text: string | null, steps: unknown[] = []) => ({ "thread/sample": { result: { sourceTurnId: "x", responseId: "r", text }, steps } })
  const texts = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)
  const setup = async (scenario: unknown) => {
    const fixture = await serverFixture(scenario)
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    })
    const methods = async (name: string) => (await fixture.log()).filter((message) => message.method === name)
    return { fixture, bridge, model: bridge.model(fixture.profile, "gpt-test"), methods }
  }

  test("a /btw message on an idle chat samples its latest turn and starts no Codex turn", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("first answer"), { complete: "completed" }]],
      handlers: { ...sample("All good, tests are green."), "thread/turns/list": { result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null } } },
    })
    try {
      await drain((await model.doStream(call("run the tests", "u1"))).stream)
      const reply = await drain((await model.doStream(call("/btw is everything okay?", "u2"))).stream)
      expect(texts(reply)).toEqual(["All good, tests are green."])
      expect(reply.at(-1)).toMatchObject({ type: "finish" })
      expect(await methods("turn/start")).toHaveLength(1)
      const [asked] = await methods("thread/sample")
      expect(asked.params).toMatchObject({ threadId: "thread-1", expectedTurnId: "turn-1" })
      expect(asked.params.allowInProgressTurn).toBeUndefined()
      expect(asked.params.prompt).toStartWith("is everything okay?")
      // The next real message is a normal turn; Codex never got the side question.
      await drain((await model.doStream(call("next", "u3"))).stream)
      expect((await methods("turn/start")).map((message) => message.params.input.at(-1).text)).toEqual(["run the tests", "next"])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("an idle /btw tells Codex which commands still run (it guesses they ended otherwise)", async () => {
    const command = { type: "commandExecution", id: "cmd-bg", command: "npm run dev", commandActions: [], cwd: ".", processId: "7", source: "unifiedExecStartup", status: "inProgress" }
    const { fixture, bridge, model, methods } = await setup({
      turns: [
        [delta("nothing runs"), { complete: "completed" }],
        [notify("item/started", { item: command }), notify("item/commandExecution/outputDelta", { itemId: "cmd-bg", delta: "ready on :5173\n" }), { complete: "completed" }],
      ],
      handlers: { ...sample("It still runs."), "thread/turns/list": { result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null } } },
    })
    try {
      await drain((await model.doStream(call("hi", "u1"))).stream)
      await drain((await model.doStream(call("/btw anything running?", "u2"))).stream)
      await drain((await model.doStream(call("start the dev server", "u3"))).stream)
      await drain((await model.doStream(call("/btw did it finish?", "u4"))).stream)
      const [none, running] = (await methods("thread/sample")).map((message) => message.params.prompt as string)
      for (const prompt of [none, running]) {
        expect(prompt).toContain("you aren't working on anything right now")
        expect(prompt).not.toContain("while you work")
      }
      expect(none).toEndWith("No command you started is running now.")
      expect(running).toContain("Commands you started that are still running now (they have not finished):\n- `npm run dev`: running for ")
      expect(running).toContain("Its output ends with:\nready on :5173")
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a thread no longer loaded is resumed first; a chat without one gets a note", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[{ complete: "completed" }]],
      handlers: {
        ...sample("Resumed answer"),
        "thread/resume": { result: { thread: { id: "thread-1" }, model: "gpt-test", initialTurnsPage: { data: [{ id: "turn-1", status: "completed", items: [] }] } } },
      },
    })
    try {
      const none = await drain((await model.doStream(call("/btw anything?", "u0", "fresh"))).stream)
      expect(texts(none)).toEqual(["This chat has no Codex conversation yet, so there's nothing to ask about. Send it as a normal message."])
      await drain((await model.doStream(call("hello", "u1"))).stream)
      await fixture.manager.stop(fixture.profile.id)
      const reply = await drain((await model.doStream(call("/btw what did you do?", "u2"))).stream)
      expect(texts(reply)).toEqual(["Resumed answer"])
      expect((await methods("thread/resume")).at(-1)?.params).toMatchObject({ threadId: "thread-1", approvalsReviewer: "user" })
      // Loaded only for the question: let go again.
      const start = Date.now()
      while (!(await methods("thread/unsubscribe")).length && Date.now() - start < 2_000) await sleep(20)
      expect((await methods("thread/unsubscribe")).map((message) => message.params)).toEqual([{ threadId: "thread-1" }])
      expect((await methods("thread/sample")).map((message) => message.params.expectedTurnId)).toEqual(["turn-1"])
      expect(await methods("turn/start")).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("one delivered with a steered message into the running turn is answered there; only the other goes to Codex", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("before"), { sleep: 500 }, delta("after"), { complete: "completed" }]],
      handlers: sample("Fine so far."),
    })
    const user = (text: string, messageId: string) => ({
      role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
    })
    try {
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      while (true) {
        const { value } = await reader.read()
        if (value?.type === "text-delta") break
      }
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      while (!(await reader.read()).done) {}
      // OpenCode's next request carries the steered message and a /btw queued with it.
      const base = call("start", "u1")
      const next: LanguageModelV3CallOptions = {
        ...base, headers: { ...base.headers, "x-opencode-user-message-id": "inbox-2" },
        prompt: [...base.prompt.slice(0, -1), user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "before" }] },
          user("also this", "inbox-1"), user("/btw all fine?", "inbox-2")],
      }
      const rest = await drain((await model.doStream(next)).stream)
      expect(texts(rest)).toEqual(["/btw all fine?\n\nFine so far.", "after"])
      expect((await methods("turn/steer")).map((message) => message.params.input[0].text)).toEqual(["also this"])
      expect(await methods("thread/sample")).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a side question before a trailing max-steps reminder is answered in the continuation", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("before"), { sleep: 500 }, delta("after"), { complete: "completed" }]],
      handlers: sample("Fine so far."),
    })
    const user = (text: string, messageId: string) => ({
      role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
    })
    try {
      const first = drain((await model.doStream(call("start", "u1"))).stream)
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      await first
      const next = call("/btw all fine?", "inbox-2")
      next.prompt = [
        user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "before" }] },
        user("also this", "inbox-1"), user("/btw all fine?", "inbox-2"),
        { role: "assistant", content: [{ type: "text", text: "Maximum steps reached. Summarize your work." }] },
      ]
      const rest = await drain((await model.doStream(next)).stream)
      expect(texts(rest)).toContain("/btw all fine?\n\nFine so far.")
      expect(await methods("thread/sample")).toHaveLength(1)
      expect(await methods("turn/start")).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("sent with send now during a turn: answered from the live turn in its reply, never steered, never asked twice", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("working"), { sleep: 400 }, delta(" done"), { complete: "completed" }]],
      handlers: sample("Still compiling, no errors so far."),
    })
    try {
      const reader = (await model.doStream(call("build it", "u1"))).stream.getReader()
      const parts: LanguageModelV3StreamPart[] = []
      while (!parts.some((part) => part.type === "text-delta")) parts.push((await reader.read()).value!)
      expect(await bridge.steerSession("chat", "inbox-btw", "/btw how is it going?")).toBe(true)
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        parts.push(value)
      }
      expect(texts(parts)).toEqual(["working", "/btw how is it going?\n\nStill compiling, no errors so far.", " done"])
      const [asked] = await methods("thread/sample")
      expect(asked.params).toMatchObject({ threadId: "thread-1", expectedTurnId: "turn-1", allowInProgressTurn: true })
      expect(await methods("turn/steer")).toHaveLength(0)
      // OpenCode delivers the message after the turn: shown already, so nothing more.
      const later = await drain((await model.doStream(call("/btw how is it going?", "inbox-btw"))).stream)
      // Invisible: OpenCode would ask Codex again after an empty step.
      expect(texts(later)).toEqual([QUIET_TEXT])
      expect(later.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      expect(await methods("thread/sample")).toHaveLength(1)
      expect(await methods("turn/start")).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a sample that tried a tool says so", async () => {
    const { fixture, bridge, model } = await setup({
      turns: [[{ complete: "completed" }]],
      handlers: { ...sample(null), "thread/turns/list": { result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null } } },
    })
    try {
      await drain((await model.doStream(call("hello", "u1"))).stream)
      expect(texts(await drain((await model.doStream(call("/btw check the logs", "u2"))).stream)))
        .toEqual(["Codex wanted to use a tool to answer this side question. Send it as a normal message, or ask it differently."])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})

test("a turn silent for long gets a notice naming what runs, and is not stopped", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "npm test", commandActions: [], cwd: ".", processId: "9", source: "unifiedExecStartup" }
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: command }), delta("testing"), { sleep: 900 }, delta(" passed"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), silenceNoticeMs: 300,
  })
  try {
    const parts = await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("run the tests", "u1"))).stream)
    const texts = parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)
    expect(texts).toHaveLength(3)
    expect(texts[0]).toBe("testing")
    expect(texts[1]).toStartWith("No output from Codex for 0s. It isn't stopped. Still running: `npm test` (no output for 0s).")
    expect(texts[2]).toBe(" passed")
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    expect((await fixture.log()).some((message) => message.method === "turn/interrupt")).toBe(false)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a sleep Codex announces (persistent reasoning) isn't silence; past its end, silence is noticed again", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "npm test", commandActions: [], cwd: ".", processId: "9", source: "unifiedExecStartup" }
  const fixture = await serverFixture({ turns: [[
    notify("item/started", { item: command }), delta("trying"),
    notify("item/started", { item: { type: "sleep", id: "s1", durationMs: 600 } }), { sleep: 700 },
    notify("item/completed", { item: { type: "sleep", id: "s1", durationMs: 600 } }), delta(" again"), { sleep: 1_000 },
    delta(" done"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), silenceNoticeMs: 300,
  })
  try {
    const parts = await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("keep trying", "u1"))).stream)
    const texts = parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)
    expect(texts[0]).toBe("trying")
    expect(texts[1]).toBe(" again")
    expect(texts[2]).toStartWith("No output from Codex for 0s.")
    expect(texts[3]).toBe(" done")
    expect(texts).toHaveLength(4)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

describe("review fixes: background commands and side questions", () => {
  const command = { type: "commandExecution", id: "cmd-bg", command: "npm run dev", commandActions: [], cwd: ".", source: "unifiedExecStartup", status: "inProgress" }

  test("deleting a chat stops its commands after its turn, also one whose process ID only Codex's list has", async () => {
    const fixture = await serverFixture({
      turns: [[notify("item/started", { item: command }), { complete: "completed" }]],
      handlers: { "thread/backgroundTerminals/list": { result: { data: [{ itemId: "cmd-bg", processId: "555", command: "npm run dev" }], nextCursor: null } } },
    })
    const bridge = new CodexBridge(fixture.manager, { cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }) })
    try {
      await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("start", "u1"))).stream)
      expect(bridge.getActivity(fixture.profile.id, "chat")).toHaveLength(1)
      await bridge.deleteSession(fixture.profile.id, "chat")
      expect((await fixture.log()).filter((message) => message.method === "thread/backgroundTerminals/terminate").map((message) => message.params))
        .toEqual([{ threadId: "thread-1", processId: "555" }])
      expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("an app-server that doesn't stop a turn and doesn't answer is stopped even with commands tracked", async () => {
    const fixture = await serverFixture({
      turns: [
        [notify("item/started", { item: { ...command, processId: "1" } }), { complete: "completed" }],
        [delta("stuck"), { waitFile: join(tmpdir(), "codex-never-there") }],
      ],
      // Codex no longer answers anything about the thread.
      handlers: { "thread/backgroundTerminals/list": { reply: false } },
    })
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }), interruptTimeoutMs: 200,
    })
    let exited = false
    fixture.manager.subscribe({ exit: () => { exited = true } })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      await drain((await model.doStream(call("start", "u1"))).stream)
      expect(bridge.getActivity(fixture.profile.id, "chat")).toHaveLength(1)
      const reader = (await model.doStream(call("again", "u2"))).stream.getReader()
      while ((await reader.read()).value?.type !== "text-delta") {}
      bridge.interruptSession("chat")
      while (!(await reader.read()).done) {}
      const start = Date.now()
      while (!exited && Date.now() - start < 8_000) await sleep(50)
      expect(exited).toBe(true)
      // Stopping it ended the command: the chat's next reply says so.
      const next = await drain((await model.doStream(call("hello", "u3"))).stream)
      expect(next.find((part) => part.type === "text-delta")).toMatchObject({
        delta: "Stopped a command Codex was running, because Codex stopped responding and was restarted: `npm run dev`. Ask Codex to start it again if needed.",
      })
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 15_000)

  test("Stop isn't held up by a side question still waiting for its answer", async () => {
    const fixture = await serverFixture({
      turns: [[delta("before"), { sleep: 300 }, delta("after"), { waitInterrupt: true }, { complete: "interrupted" }]],
      handlers: { "thread/sample": { before: [{ sleep: 5_000 }], result: { text: "late" } } },
    })
    const bridge = new CodexBridge(fixture.manager, { cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }) })
    const user = (text: string, messageId: string) => ({
      role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      const reader = (await model.doStream(call("start", "u1"))).stream.getReader()
      while ((await reader.read()).value?.type !== "text-delta") {}
      expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
      while (!(await reader.read()).done) {}
      const base = call("start", "u1")
      const next: LanguageModelV3CallOptions = {
        ...base, headers: { ...base.headers, "x-opencode-user-message-id": "inbox-2" },
        prompt: [...base.prompt.slice(0, -1), user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "before" }] },
          user("also this", "inbox-1"), user("/btw all fine?", "inbox-2")],
      }
      const second = (await model.doStream(next)).stream.getReader()
      while ((await second.read()).value?.type !== "text-delta") {}
      const stopped = Date.now()
      bridge.interruptSession("chat")
      while (!(await second.read()).done) {}
      expect(Date.now() - stopped).toBeLessThan(2_000)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 15_000)
})

describe("messages OpenCode delivers together as one new turn", () => {
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  const batch = (...messages: ReturnType<typeof user>[]): LanguageModelV3CallOptions => ({
    headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": messages.at(-1)!.providerOptions.codexMultiuser.messageId },
    prompt: [user("hello", "u1"), { role: "assistant", content: [{ type: "text", text: "hi" }] }, ...messages],
  })
  const texts = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta)
  const setup = async (scenario: unknown) => {
    const fixture = await serverFixture(scenario)
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    })
    const methods = async (name: string) => (await fixture.log()).filter((message) => message.method === name)
    return { fixture, bridge, model: bridge.model(fixture.profile, "gpt-test"), methods }
  }
  const turnsList = { "thread/turns/list": { result: { data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null } } }

  const quotaError = { message: "Quota unavailable", codexErrorInfo: "usageLimitExceeded" }
  const assistantReply = (parts: LanguageModelV3StreamPart[]) => ({
    role: "assistant" as const,
    content: parts.flatMap((part) => part.type === "text-delta"
      ? [{ type: "text" as const, text: part.delta, providerOptions: part.providerMetadata }] : []),
  })
  const inputs = (turns: { params: { input: { text: string }[] } }[]) =>
    turns.map((message) => message.params.input.map((part) => part.text))

  test("quota notices leave every unanswered message for one turn after recovery", async () => {
    const { fixture, bridge, model, methods } = await setup({ turns: [
      [delta("answered"), { complete: "completed" }],
      [{ complete: "failed", error: quotaError }],
      [delta("caught up"), { complete: "completed" }],
    ] })
    const prompt: LanguageModelV3CallOptions["prompt"] = []
    const send = async (text: string, id: string) => {
      prompt.push(user(text, id))
      const parts = await drain((await model.doStream({ ...batch(user(text, id)), prompt: [...prompt] })).stream)
      prompt.push(assistantReply(parts))
      return parts
    }
    try {
      expect(texts(await send("already answered", "u1"))).toEqual(["answered"])
      for (const [index, text] of ["rejected", "first blocked", "second blocked", "third blocked"].entries()) {
        expect((await send(text, "quota-" + index)).at(-1)).toMatchObject({ finishReason: { raw: "rate_limited" } })
      }
      expect(inputs(await methods("turn/start"))).toEqual([["already answered"], ["rejected"]])
      bridge.clearQuota(fixture.profile.id)
      expect(texts(await send("new message", "u2"))).toEqual(["caught up"])
      expect(inputs(await methods("turn/start"))).toEqual([
        ["already answered"], ["rejected"], ["rejected", "first blocked", "second blocked", "third blocked", "new message"],
      ])
      await send("next", "u3")
      expect(inputs(await methods("turn/start")).at(-1)).toEqual(["next"])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("background-result messages survive a local notice and a bridge restart", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("answered"), { complete: "completed" }], [{ complete: "failed", error: quotaError }], [{ complete: "completed" }]],
    })
    const first = user("already answered", "u1")
    const waiting = user("still waiting", "u2")
    const restarted = new CodexBridge(new ServerManager(fixture.serverOptions), {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    })
    try {
      const answered = assistantReply(await drain((await model.doStream({ ...batch(first), prompt: [first] })).stream))
      const rejected = assistantReply(await drain((await model.doStream({ ...batch(waiting), prompt: [first, answered, waiting] })).stream))
      // With the quota guard up, an OpenCode request can contain only a background result as its new input.
      const background = user('<background-result kind="subagent">First finished</background-result>', "bg1")
      const blocked = await drain((await model.doStream({ ...batch(background), prompt: [first, answered, waiting, rejected, background] })).stream)
      expect(blocked.at(-1)).toMatchObject({ finishReason: { raw: "rate_limited" } })
      await bridge.dispose()
      const next = [
        user('<background-result kind="subagent">Second finished</background-result>', "bg2"),
        user('<background-result kind="subagent">Third finished</background-result>', "bg3"),
      ]
      const options = batch(...next)
      options.prompt = [first, answered, waiting, rejected, background, assistantReply(blocked), ...next]
      await drain((await restarted.model(fixture.profile, "gpt-test").doStream(options)).stream)
      expect(inputs(await methods("turn/start"))).toEqual([
        ["already answered"], ["still waiting"], ["still waiting", background.content[0].text, ...next.map((message) => message.content[0].text)],
      ])
    } finally {
      await restarted.dispose()
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("a local notice leaves unseen messages pending without re-sending a start or a steer", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("partial"), { sleep: 1000 }, { complete: "interrupted" }], [{ complete: "completed" }]],
      steers: [[]],
    })
    const started = user("already started", "u1")
    const steered = user("already steered", "u2")
    const unseen = user("unseen", "u3")
    const next = user("next", "u4")
    try {
      const reader = (await model.doStream({ ...batch(started), prompt: [started] })).stream.getReader()
      let chunk = await reader.read()
      while (!chunk.done && chunk.value.type !== "text-delta") chunk = await reader.read()
      expect(chunk.value?.type).toBe("text-delta")
      const during = drain((await model.doStream({ ...batch(steered), prompt: [started, steered] })).stream)
      while (!(await reader.read()).done) {}
      await during
      const local = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "A local notice", providerOptions: { [fixture.profile.id]: { codexLocal: true } } }],
      }
      const after = await drain((await model.doStream({ ...batch(next), prompt: [started, steered, unseen, local, next] })).stream)
      expect(after.filter((part) => part.type === "error")).toEqual([])
      await drain((await model.doStream({ ...batch(steered), prompt: [started, steered, local] })).stream)
      expect((await methods("turn/steer")).map((message) => message.params.clientUserMessageId)).toEqual(["u2"])
      expect(inputs(await methods("turn/start"))).toEqual([["already started"], ["unseen", "next"]])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("a bridge restart does not ask an answered side question again", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[delta("hello"), { complete: "completed" }]],
      handlers: {
        ...turnsList,
        "thread/sample": { result: { text: "Side answer" } },
        "thread/resume": { result: { thread: { id: "thread-1" }, initialTurnsPage: { data: [{ id: "turn-1", status: "completed" }] } } },
      },
    })
    const restarted = new CodexBridge(new ServerManager(fixture.serverOptions), {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    })
    try {
      const first = user("start", "u1")
      const reply = assistantReply(await drain((await model.doStream({ ...batch(first), prompt: [first] })).stream))
      const side = user("/btw one?", "u2")
      const sideResult = await drain((await model.doStream({ ...batch(side), prompt: [first, reply, side] })).stream)
      expect(texts(sideResult)).toEqual(["Side answer"])
      await bridge.dispose()

      const next = user("go on", "u3")
      const after = await drain((await restarted.model(fixture.profile, "gpt-test").doStream({
        ...batch(next), prompt: [first, reply, side, assistantReply(sideResult), next],
      })).stream)
      expect(texts(after)).toEqual(["hello"])
      expect(await methods("thread/sample")).toHaveLength(1)
      expect(inputs(await methods("turn/start"))).toEqual([["start"], ["go on"]])
    } finally {
      await restarted.dispose()
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("a bridge restart skips a large accepted batch and its steered messages", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[{ sleep: 500 }, { complete: "interrupted" }]],
      steers: [[]],
    })
    const restarted = new CodexBridge(new ServerManager(fixture.serverOptions), {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    })
    const starting = Array.from({ length: 145 }, (_, i) => user("input " + i, "u" + i))
    const steering = [user("steer one", "s1"), user("steer two", "s2")]
    const notice = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "A local notice", providerOptions: { [fixture.profile.id]: { codexLocal: true } } }],
    }
    try {
      const first = drain((await model.doStream({ ...batch(...starting), prompt: starting })).stream)
      const second = drain((await model.doStream(batch(...steering))).stream)
      await Promise.all([first, second])
      expect(inputs(await methods("turn/steer"))).toEqual([["steer one", "steer two"]])
      const stored = await new ThreadStore({ homeDir: fixture.dir }).get(fixture.profile.id, "chat")
      await bridge.dispose()

      const next = user("go on", "next")
      const resumed = restarted.model(fixture.profile, "gpt-test")
      await drain((await resumed.doStream({ ...batch(next), prompt: [...starting, ...steering, notice, next] })).stream)
      await drain((await resumed.doStream({ ...batch(steering[1]), prompt: [...steering, notice] })).stream)
      expect(inputs(await methods("turn/start"))).toEqual([starting.map((message) => message.content[0].text), ["go on"]])
      expect(stored?.sentMessageIds).toEqual(starting.map((message) => message.providerOptions.codexMultiuser.messageId))
      expect(stored?.steeredMessageIds).toEqual(["s1", "s2"])
    } finally {
      await restarted.dispose()
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("a clean real reply prunes the stored start and steer IDs from earlier turns", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [
        [{ sleep: 500 }, { complete: "interrupted" }],
        [{ complete: "completed" }],
        [delta("answered"), { complete: "completed" }],
      ],
      steers: [[]],
      handlers: { ...turnsList, "thread/sample": { result: { text: "Side answer" } } },
    })
    const store = new ThreadStore({ homeDir: fixture.dir })
    const starting = Array.from({ length: 70 }, (_, i) => user("input " + i, "u" + i))
    const steering = [user("steer one", "s1"), user("steer two", "s2")]
    try {
      const first = drain((await model.doStream({ ...batch(...starting), prompt: starting })).stream)
      const second = drain((await model.doStream(batch(...steering))).stream)
      await Promise.all([first, second])
      const original = await store.get(fixture.profile.id, "chat")
      expect(original?.sentMessageIds).toHaveLength(70)
      expect(original?.steeredMessageIds).toEqual(["s1", "s2"])

      const noReply = user("no reply", "quiet")
      const side = user("/btw all fine?", "side")
      const local = await drain((await model.doStream({
        ...batch(side), prompt: [...starting, ...steering, noReply, side],
      })).stream)
      expect(texts(local)).toEqual(["/btw all fine?\n\nSide answer"])
      const quiet = await store.get(fixture.profile.id, "chat")
      expect(quiet?.sentMessageIds).toContain("u69")
      expect(quiet?.steeredMessageIds).toEqual(["s1", "s2"])

      const next = user("go on", "next")
      const reply = await drain((await model.doStream(batch(next))).stream)
      expect(texts(reply)).toEqual(["answered"])
      const stored = await store.get(fixture.profile.id, "chat")
      expect(stored?.sentMessageIds).toEqual(["next"])
      expect(stored?.steeredMessageIds).toEqual([])
      expect(await methods("turn/start")).toHaveLength(3)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("an already delivered steer succeeds without handing over the active reply", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [
        [{ complete: "interrupted" }],
        [delta("working"), { sleep: 500 }, delta("finished"), { complete: "completed" }],
      ],
    })
    try {
      await drain((await model.doStream(batch(user("already received", "u1")))).stream)
      const reply = drain((await model.doStream(batch(user("work", "u2")))).stream)
      expect(await bridge.steerSession("chat", "u1", "already received")).toBe(true)
      expect(texts(await reply)).toEqual(["working", "finished"])
      expect(await methods("turn/steer")).toHaveLength(0)
      expect(await methods("turn/start")).toHaveLength(2)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("a quota-rejected turn retries the messages it accepted by steer", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[{ waitInterrupt: true }], [{ complete: "completed" }]],
      steers: [[{ complete: "failed", error: quotaError }]],
    })
    const started = user("started", "u1")
    const steering = [user("steer one", "s1"), user("steer two", "s2")]
    try {
      const first = drain((await model.doStream({ ...batch(started), prompt: [started] })).stream)
      const second = drain((await model.doStream(batch(...steering))).stream)
      const [rejected] = await Promise.all([first, second])
      expect(rejected.at(-1)).toMatchObject({ finishReason: { raw: "rate_limited" } })
      expect(inputs(await methods("turn/steer"))).toEqual([["steer one", "steer two"]])

      bridge.clearQuota(fixture.profile.id)
      const next = user("go on", "next")
      await drain((await model.doStream({
        ...batch(next), prompt: [started, ...steering, assistantReply(rejected), next],
      })).stream)
      expect(inputs(await methods("turn/start"))).toEqual([["started"], ["started", "steer one", "steer two", "go on"]])
      const stored = await new ThreadStore({ homeDir: fixture.dir }).get(fixture.profile.id, "chat")
      expect(stored?.steeredMessageIds).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("a /btw after a message: the message goes to Codex, the /btw is answered beside it", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[{ complete: "completed" }], [delta("working on it"), { sleep: 300 }, { complete: "completed" }]],
      handlers: { "thread/sample": { result: { text: "All fine." } }, ...turnsList },
    })
    try {
      const first = call("hello", "u1")
      first.prompt = first.prompt.slice(-1)
      await drain((await model.doStream(first)).stream)
      const reply = await drain((await model.doStream(batch(user("fix the build", "u2"), user("/btw is it safe?", "u3")))).stream)
      expect(texts(reply)).toContain("/btw is it safe?\n\nAll fine.")
      expect(texts(reply)).toContain("working on it")
      const turns = (await methods("turn/start")).map((message) => message.params)
      expect(turns.at(-1)).toMatchObject({ clientUserMessageId: "u2", input: [{ type: "text", text: "fix the build" }] })
      expect(await methods("thread/sample")).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a /btw before a message and two /btw alone are all answered", async () => {
    const { fixture, bridge, model, methods } = await setup({
      turns: [[{ complete: "completed" }], [delta("done"), { complete: "completed" }]],
      handlers: { "thread/sample": { result: { text: "Yes." } }, ...turnsList },
    })
    try {
      const first = call("hello", "u1")
      first.prompt = first.prompt.slice(-1)
      await drain((await model.doStream(first)).stream)
      const both = await drain((await model.doStream(batch(user("/btw one?", "u2"), user("/btw two?", "u3")))).stream)
      expect(texts(both)).toEqual(["/btw one?\n\nYes.", "/btw two?\n\nYes."])
      expect(await methods("turn/start")).toHaveLength(1)
      const mixed = await drain((await model.doStream(batch(user("/btw three?", "u4"), user("go on", "u5")))).stream)
      expect(texts(mixed)).toContain("/btw three?\n\nYes.")
      expect((await methods("turn/start")).at(-1)?.params).toMatchObject({ clientUserMessageId: "u5", input: [{ type: "text", text: "go on" }] })
      expect(await methods("thread/sample")).toHaveLength(3)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("two messages delivered together both reach Codex in one turn; one Codex already has is not sent again", async () => {
    const { fixture, bridge, model, methods } = await setup({ turns: [[{ complete: "interrupted" }], [{ complete: "completed" }], [{ complete: "completed" }]] })
    try {
      // u1's turn left no reply in the chat: OpenCode's next request still has it before u2.
      await drain((await model.doStream({ ...batch(user("first", "u1")), prompt: [user("first", "u1")] })).stream)
      await drain((await model.doStream({ ...batch(user("first", "u1"), user("second", "u2")), prompt: [user("first", "u1"), user("second", "u2")] })).stream)
      await drain((await model.doStream(batch(user("third", "u3"), user("fourth", "u4")))).stream)
      expect((await methods("turn/start")).map((message) => message.params.input.map((part: any) => part.text))).toEqual([
        ["first"], ["second"], ["third", "fourth"],
      ])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})

describe("a command that ends after its turn wakes the idle chat, and Codex gets one note about it", () => {
  const command = { type: "commandExecution", id: "cmd-bg", command: "npm test", commandActions: [], cwd: ".", processId: "41", source: "unifiedExecStartup", status: "inProgress" }
  const end = (id: string, exitCode: number, aggregatedOutput: string | null) =>
    notify("item/completed", { item: { ...command, id, status: exitCode === 0 ? "completed" : "failed", exitCode, aggregatedOutput } })
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  const wakeCall = (...messages: ReturnType<typeof user>[]): LanguageModelV3CallOptions => ({
    headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": messages.at(-1)!.providerOptions.codexMultiuser.messageId },
    prompt: [user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "started" }] }, ...messages],
  })
  const setup = async (scenario: unknown, wake: (text: string) => Promise<boolean> = async () => true) => {
    const fixture = await serverFixture(scenario)
    const wakes: string[] = []
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
      wakeDelayMs: 100, wakeRetryMs: 200,
      wakeSession: (profileId, sessionId, text) => {
        expect([profileId, sessionId]).toEqual([fixture.profile.id, "chat"])
        wakes.push(text)
        return wake(text)
      },
    })
    const methods = async (name: string) => (await fixture.log()).filter((message) => message.method === name)
    const model = bridge.model(fixture.profile, "gpt-test")
    return { fixture, bridge, wakes, methods, model, start: async () => drain((await model.doStream(call("start", "u1"))).stream) }
  }
  const until = async (check: () => boolean | Promise<boolean>, ms = 3_000) => {
    const start = Date.now()
    while (!await check() && Date.now() - start < ms) await sleep(20)
  }

  test("two commands ending close together give one wake; its turn sends Codex the note, never the wake text", async () => {
    const kid = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "kid", ...params } } })
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [
        notify("item/started", { item: command }),
        notify("item/started", { item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "helper" } }),
        kid("turn/started", { turn: { id: "k1", rootTurnId: "$TURN", status: "inProgress", items: [] } }),
        kid("item/started", { turnId: "k1", item: { ...command, id: "kid-cmd", command: "cargo build" } }),
        kid("turn/completed", { turn: { id: "k1", rootTurnId: "$TURN", status: "completed", items: [], error: null } }),
        { complete: "completed" }, { sleep: 200 },
        end("cmd-bg", 1, `${"x".repeat(3_000)}\n2 tests failed`),
        { notify: { method: "item/completed", params: { threadId: "kid", item: { ...command, id: "kid-cmd", command: "cargo build", status: "completed", exitCode: 0, aggregatedOutput: "" } } } },
      ],
      [delta("The tests failed."), { complete: "completed" }],
    ] })
    try {
      await start()
      await until(() => wakes.length > 0)
      await sleep(300)
      expect(wakes).toEqual(["Background work Codex started has finished. Its follow-up is below."])
      // OpenCode delivers the wake as a queued message: its turn carries the note.
      const reply = await drain((await model.doStream(wakeCall(user(wakes[0], "w1")))).stream)
      expect(reply.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["The tests failed."])
      const turn = (await methods("turn/start")).at(-1)!.params
      expect(turn.clientUserMessageId).toBe("w1")
      expect(turn.input).toHaveLength(1)
      const note: string = turn.input[0].text
      expect(note).toStartWith("[OpenCode: 2 background commands you started have finished.]")
      expect(note).toContain("- `npm test` exited with code 1.\nLast output:\n```\n…")
      expect(note).toContain("2 tests failed\n```")
      expect(note).toContain("- `cargo build` (run by subagent helper) exited with code 0. No output.")
      expect(note.length).toBeLessThan(2_600)
      expect(note).not.toContain(wakes[0])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a wake folded into a checkpoint OpenCode made for it still carries its note", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, end("cmd-bg", 0, "ok")],
      [delta("The tests passed."), { complete: "completed" }],
    ] })
    try {
      await start()
      await until(() => wakes.length > 0)
      const recent = `[User]: start\n\n[Assistant]: started\n\n[Synthetic context]: ${wakes[0]}`
      bridge.rememberPrompt("chat", { id: "w1", text: wakes[0], attachments: false })
      const tail = bridge.foldedTailFor("chat", recent)
      expect(tail.map(({ id }) => id)).toEqual(["w1"])
      const prompt = [
        user(`<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\nsummary\n</summary>\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`, "c1"),
        ...tail.map(({ id, content }) => user(content[0].text, id)),
      ]
      const reply = await drain((await model.doStream({ headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": "w1" }, prompt })).stream)
      expect(reply.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["The tests passed."])
      const input = (await methods("turn/start")).at(-1)!.params.input
      expect(input.at(-1).text).toStartWith("[OpenCode: a background command you started has finished.]")
      expect(input.map((part: any) => part.text).join()).not.toContain("<conversation-checkpoint>")
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a wake that only gets a quota notice carries its note after recovery", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, end("cmd-bg", 0, "ok")],
      [{ complete: "failed", error: { message: "Quota unavailable", codexErrorInfo: "usageLimitExceeded" } }],
      [{ complete: "completed" }],
    ] })
    try {
      await start()
      await until(() => wakes.length > 0)
      expect(wakes).toHaveLength(1)
      const wake = user(wakes[0], "w1")
      const blocked = await drain((await model.doStream(wakeCall(wake))).stream)
      expect(blocked.at(-1)).toMatchObject({ finishReason: { raw: "rate_limited" } })
      bridge.clearQuota(fixture.profile.id)
      const next = wakeCall(wake, user("what happened?", "u2"))
      next.prompt.splice(-1, 0, {
        role: "assistant",
        content: blocked.flatMap((part) => part.type === "text-delta"
          ? [{ type: "text", text: part.delta, providerOptions: part.providerMetadata }] : []),
      })
      await drain((await model.doStream(next)).stream)
      const turns = await methods("turn/start")
      expect(turns).toHaveLength(3)
      expect(turns[2].params.input.map((part: { text: string }) => part.text)).toEqual([
        turns[1].params.input[0].text, "what happened?",
      ])
      expect(turns[1].params.input[0].text).toContain("npm test")
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }, 20_000)

  test("the user's own message first: its turn carries the note, and the late wake ends without a model call", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, end("cmd-bg", 0, "ok")],
      [{ complete: "completed" }],
    ] })
    try {
      await start()
      await until(() => wakes.length > 0)
      await drain((await model.doStream(wakeCall(user("what now?", "u2")))).stream)
      const input = (await methods("turn/start")).at(-1)!.params.input.map((part: any) => part.text)
      expect(input).toHaveLength(2)
      expect(input[0]).toContain("`npm test` exited with code 0")
      expect(input[1]).toBe("what now?")
      const late = await drain((await model.doStream(wakeCall(user("what now?", "u2"), user(wakes[0], "w1")))).stream)
      expect(late.flatMap((part) => part.type === "text-delta" ? [part.delta] : [])).toEqual([QUIET_TEXT])
      expect(await methods("turn/start")).toHaveLength(2)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("no wake for a command the user stopped, one that ended in its turn, or after Reset", async () => {
    const { fixture, bridge, wakes, start } = await setup({
      turns: [
        [notify("item/started", { item: { ...command, id: "quick" } }), end("quick", 0, "done"), notify("item/started", { item: command }), { complete: "completed" }],
        [notify("item/started", { item: { ...command, id: "late", processId: "42" } }), { complete: "completed" }, { sleep: 400 }, end("late", 0, "")],
      ],
      handlers: { "thread/backgroundTerminals/terminate": { result: { terminated: true }, steps: [end("cmd-bg", -1, "")] } },
    })
    try {
      await start()
      expect(await bridge.stopCommand(fixture.profile.id, "chat", "thread-1:cmd-bg")).toBe(true)
      await until(() => !bridge.getActivity(fixture.profile.id, "chat").length)
      await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("again", "u2"))).stream)
      await bridge.forget(fixture.profile.id, "chat")
      await sleep(800)
      expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
      expect(wakes).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a woken turn stopped before Codex starts it: no second wake, the next turn carries the note", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, end("cmd-bg", 0, "ok")],
      [{ complete: "completed" }],
    ], handlers: {
      "thread/resume": { before: [{ sleep: 600 }], result: { thread: { id: "thread-1" }, model: "gpt-test", initialTurnsPage: { data: [] } } },
    } })
    try {
      await start()
      await until(() => wakes.length > 0)
      // Codex restarted meanwhile: the woken turn waits for its thread, and is stopped then.
      await fixture.manager.stop(fixture.profile.id)
      const stop = new AbortController()
      setTimeout(() => stop.abort(), 200)
      await drain((await model.doStream({ ...wakeCall(user(wakes[0], "w1")), abortSignal: stop.signal })).stream).catch(() => [])
      await sleep(600)
      expect(wakes).toHaveLength(1)
      expect(await methods("turn/start")).toHaveLength(1)
      await drain((await model.doStream(wakeCall(user(wakes[0], "w1"), user("and?", "u2")))).stream)
      const input = (await methods("turn/start")).at(-1)!.params.input.map((part: any) => part.text)
      expect(input[0]).toContain("`npm test` exited with code 0")
      expect(input.at(-1)).toBe("and?")
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("Reset while a woken turn waits for Codex: the old thread's note is dropped, nothing wakes the chat", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, end("cmd-bg", 0, "ok")],
      [{ complete: "completed" }],
    ], handlers: {
      "thread/resume": { before: [{ sleep: 600 }], result: { thread: { id: "thread-1" }, model: "gpt-test", initialTurnsPage: { data: [] } } },
    } })
    try {
      await start()
      await until(() => wakes.length > 0)
      await fixture.manager.stop(fixture.profile.id)
      const woken = model.doStream(wakeCall(user(wakes[0], "w1"))).then((result) => drain(result.stream)).catch(() => [])
      await sleep(200)
      await bridge.forget(fixture.profile.id, "chat")
      await woken
      await sleep(600)
      expect(wakes).toHaveLength(1)
      await drain((await model.doStream(call("fresh start", "u3"))).stream)
      const input = (await methods("turn/start")).at(-1)!.params.input.map((part: any) => part.text)
      expect(input.at(-1)).toBe("fresh start")
      expect(input.some((text: string) => text.includes("exited with code"))).toBe(false)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a failed wake is tried once more, then the chat's next turn carries the note", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, end("cmd-bg", 0, "ok")],
      [{ complete: "completed" }],
    ] }, async () => { throw new Error("OpenCode is busy") })
    try {
      await start()
      await until(() => wakes.length >= 2)
      await sleep(600)
      expect(wakes).toHaveLength(2)
      await drain((await model.doStream(wakeCall(user("hi", "u2")))).stream)
      expect((await methods("turn/start")).at(-1)!.params.input[0].text).toContain("`npm test` exited with code 0")
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("an earlier turn's command ending while a later turn runs: that turn gets the note as a steer, no wake", async () => {
    const { fixture, bridge, wakes, methods, model, start } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }],
      [delta("working"), { sleep: 100 }, end("cmd-bg", 0, "all passed"), { sleep: 600 }, { complete: "completed" }],
    ] })
    try {
      await start()
      await drain((await model.doStream(wakeCall(user("next task", "u2")))).stream)
      const steer = (await methods("turn/steer")).map((message) => message.params)
      expect(steer).toHaveLength(1)
      expect(steer[0].input[0].text).toContain("- `npm test` exited with code 0.")
      await sleep(300)
      expect(wakes).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a subagent's command ending while the chat's turn runs: the turn gets the note as a steer, no wake", async () => {
    const kid = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "kid", ...params } } })
    const { fixture, bridge, wakes, methods, start } = await setup({ turns: [[
      notify("item/started", { item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "helper" } }),
      kid("turn/started", { turn: { id: "k1", rootTurnId: "$TURN", status: "inProgress", items: [] } }),
      kid("item/started", { turnId: "k1", item: { ...command, id: "kid-cmd" } }),
      kid("turn/completed", { turn: { id: "k1", rootTurnId: "$TURN", status: "completed", items: [], error: null } }),
      { sleep: 100 },
      { notify: { method: "item/completed", params: { threadId: "kid", item: { ...command, id: "kid-cmd", status: "completed", exitCode: 0, aggregatedOutput: "fine" } } } },
      { sleep: 600 }, { complete: "completed" },
    ]] })
    try {
      await start()
      const steer = (await methods("turn/steer")).map((message) => message.params)
      expect(steer).toHaveLength(1)
      expect(steer[0].input[0].text).toContain("- `npm test` (run by subagent helper) exited with code 0.")
      await sleep(300)
      expect(wakes).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})

describe("commands the plugin's stops end are named in the chat's next reply", () => {
  const command = { type: "commandExecution", id: "cmd-bg", command: "npm run dev", commandActions: [], cwd: ".", processId: "7", source: "unifiedExecStartup", status: "inProgress" }
  const options = (dir: string) => ({ cwd: dir, paths: { homeDir: dir }, selection: (_: unknown, model: string) => ({ model, fast: false }) })
  const local = (parts: LanguageModelV3StreamPart[]) => parts.filter((part: any) => part.type === "text-delta" && part.providerMetadata?.["codex-default"]?.codexLocal)
    .map((part: any) => part.delta)

  test("a profile's stop: the caller learns the commands, the next reply names them once, Codex never sees it", async () => {
    const fixture = await serverFixture({ turns: [[notify("item/started", { item: command }), { complete: "completed" }]] })
    const bridge = new CodexBridge(fixture.manager, options(fixture.dir))
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      await drain((await model.doStream(call("start", "u1"))).stream)
      expect(bridge.runningCommands(fixture.profile.id)).toEqual(["npm run dev"])
      expect(bridge.stopProfile(fixture.profile.id, "replaced")).toEqual(["npm run dev"])
      await fixture.manager.stop(fixture.profile.id)
      expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([])
      const next = await drain((await model.doStream(call("hello", "u2"))).stream)
      expect(local(next)).toEqual([
        "Stopped a command Codex was running, because the profile's Codex folder or the Codex program changed, which restarted Codex: `npm run dev`. Ask Codex to start it again if needed.",
      ])
      expect(JSON.stringify((await fixture.log()).filter((message) => message.method === "turn/start"))).not.toContain("Stopped")
      expect(local(await drain((await model.doStream(call("again", "u3"))).stream))).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a removed profile: the caller learns the commands, nothing is kept for its chats", async () => {
    const fixture = await serverFixture({ turns: [[notify("item/started", { item: command }), { complete: "completed" }]] })
    const first = new CodexBridge(fixture.manager, options(fixture.dir))
    await drain((await first.model(fixture.profile, "gpt-test").doStream(call("start", "u1"))).stream)
    expect(first.stopProfile(fixture.profile.id, "removed")).toEqual(["npm run dev"])
    await first.dispose()
    const { ServerManager } = await import("../src/server-manager.js")
    const manager = new ServerManager(fixture.serverOptions)
    const second = new CodexBridge(manager, options(fixture.dir))
    try {
      expect(local(await drain((await second.model(fixture.profile, "gpt-test").doStream(call("hello", "u2"))).stream))).toEqual([])
    } finally {
      await second.dispose()
      await manager.dispose()
      await fixture.dispose()
    }
  })

  test("Codex exiting on its own ends them too", async () => {
    const fixture = await serverFixture({ turns: [[notify("item/started", { item: command }), { complete: "completed" }, { sleep: 100 }, { exit: 1 }]] })
    const bridge = new CodexBridge(fixture.manager, options(fixture.dir))
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      await drain((await model.doStream(call("start", "u1"))).stream)
      const start = Date.now()
      while (bridge.getActivity(fixture.profile.id, "chat").length && Date.now() - start < 3_000) await sleep(20)
      expect(local(await drain((await model.doStream(call("hello", "u2"))).stream))[0]).toStartWith(
        "Stopped a command Codex was running, because Codex stopped unexpectedly: `npm run dev`.",
      )
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a plugin reload: the next plugin's first reply in the chat names them", async () => {
    const fixture = await serverFixture({ turns: [[notify("item/started", { item: command }), { complete: "completed" }]] })
    const first = new CodexBridge(fixture.manager, options(fixture.dir))
    await drain((await first.model(fixture.profile, "gpt-test").doStream(call("start", "u1"))).stream)
    await first.dispose()
    const { ServerManager } = await import("../src/server-manager.js")
    const manager = new ServerManager(fixture.serverOptions)
    const second = new CodexBridge(manager, options(fixture.dir))
    try {
      const model = second.model(fixture.profile, "gpt-test")
      expect(local(await drain((await model.doStream(call("hello", "u2"))).stream))).toEqual([
        "Stopped a command Codex was running, because OpenCode closed or reloaded the Codex plugin: `npm run dev`. Ask Codex to start it again if needed.",
      ])
      expect(local(await drain((await model.doStream(call("again", "u3"))).stream))).toEqual([])
    } finally {
      await second.dispose()
      await fixture.dispose()
    }
  })

  test("Reset keeps them running and listed, with nothing to say", async () => {
    const fixture = await serverFixture({ turns: [[notify("item/started", { item: command }), { complete: "completed" }]] })
    const bridge = new CodexBridge(fixture.manager, options(fixture.dir))
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      await drain((await model.doStream(call("start", "u1"))).stream)
      await bridge.forget(fixture.profile.id, "chat")
      expect(bridge.getActivity(fixture.profile.id, "chat")).toEqual([expect.objectContaining({ label: "npm run dev" })])
      const next = await drain((await model.doStream(call("hello", "u2"))).stream)
      expect(local(next)).toEqual([])
      const log = await fixture.log()
      expect(log.some((message) => message.method === "thread/backgroundTerminals/terminate")).toBe(false)
      expect(log.filter((message) => message.method === "thread/start")).toHaveLength(2)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})

describe("Codex subagents that go on after the turn that started them", () => {
  const user = (text: string, messageId: string) => ({
    role: "user" as const, content: [{ type: "text" as const, text }], providerOptions: { codexMultiuser: { messageId } },
  })
  const on = (threadId: string, method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId, ...params } } })
  const spawn = (id: string, name: string, from?: string) => from
    ? on(from, "item/started", { turnId: `${from}-1`, item: { type: "subAgentActivity", id: `spawn-${id}`, kind: "started", agentThreadId: id, agentPath: `/root/${name}` } })
    : notify("item/started", { item: { type: "subAgentActivity", id: `spawn-${id}`, kind: "started", agentThreadId: id, agentPath: `/root/${name}` } })
  const begin = (id: string) => on(id, "turn/started", { turn: { id: `${id}-1`, rootTurnId: "$TURN", status: "inProgress", items: [] } })
  const says = (id: string, text: string) => on(id, "item/completed", { turnId: `${id}-1`, item: { type: "agentMessage", id: `${id}-m`, text } })
  const ends = (id: string, status = "completed", message?: string) =>
    on(id, "turn/completed", { turn: { id: `${id}-1`, rootTurnId: "$TURN", status, items: [], error: message ? { message } : null } })
  const shell = (id: string, item: string, command: string) =>
    on(id, "item/started", { turnId: `${id}-1`, item: { type: "commandExecution", id: item, command, commandActions: [], cwd: ".", processId: "7", status: "inProgress" } })
  const setup = async (scenario: unknown, options: Record<string, unknown> = {}) => {
    const fixture = await serverFixture(scenario)
    const wakes: string[] = []
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
      wakeDelayMs: 100, wakeRetryMs: 200,
      wakeSession: async (_profileId, _sessionId, text) => {
        wakes.push(text)
        return true
      },
      ...options,
    })
    const model = bridge.model(fixture.profile, "gpt-test")
    const activity = () => bridge.getActivity(fixture.profile.id, "chat")
    const turns = async () => (await fixture.log()).filter((message) => message.method === "turn/start")
    return {
      fixture, bridge, wakes, model, activity, turns,
      start: async (id = "u1") => drain((await model.doStream(call("start", id))).stream),
      dispose: async () => {
        await bridge.dispose()
        await fixture.dispose()
      },
    }
  }
  const until = async (check: () => boolean, ms = 3_000) => {
    const start = Date.now()
    while (!check() && Date.now() - start < ms) await sleep(10)
  }

  test("both stay in the live status with what they do, and one wake brings Codex their results", async () => {
    const t = await setup({ turns: [
      [
        spawn("kid", "counter"), begin("kid"), spawn("kid2", "lister"), begin("kid2"), { complete: "completed" }, { sleep: 100 },
        shell("kid", "late", "cargo test"), { sleep: 300 },
        on("kid", "item/completed", { turnId: "kid-1", item: { type: "commandExecution", id: "late", command: "cargo test", status: "completed", exitCode: 0, aggregatedOutput: "" } }),
        says("kid", "There are 42 files."), ends("kid"), ends("kid2", "failed", "Model overloaded"),
      ],
      [delta("42 files."), { complete: "completed" }],
    ] })
    try {
      await t.start()
      expect(t.activity().map((item) => [item.kind, item.id, item.label])).toEqual([["subagent", "kid", "counter"], ["subagent", "kid2", "lister"]])
      await until(() => t.activity().length === 3)
      expect(t.activity().find((item) => item.kind === "command")).toMatchObject({ label: "cargo test", agent: "counter" })
      expect(t.activity().find((item) => item.id === "kid")).toMatchObject({ tools: 1, lastAction: "Bash: cargo" })
      await until(() => t.wakes.length > 0)
      await sleep(250)
      expect(t.wakes).toHaveLength(1)
      expect(t.activity()).toEqual([])
      await drain((await t.model.doStream({
        headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": "w1" },
        prompt: [user("start", "u1"), { role: "assistant", content: [{ type: "text", text: "started" }] }, user(t.wakes[0], "w1")],
      })).stream)
      const note: string = (await t.turns()).at(-1)!.params.input[0].text
      expect(note).toStartWith("[OpenCode: 2 subagents you started have finished.]")
      expect(note).toContain("- Subagent counter finished.\nIts last message:\n```\nThere are 42 files.\n```")
      expect(note).toContain("- Subagent lister failed.\nIts last message:\n```\nModel overloaded\n```")
    } finally {
      await t.dispose()
    }
  })

  test("one that ends during a later turn, or is interrupted, or after Reset, gets no note", async () => {
    const t = await setup({ turns: [
      [spawn("kid", "a"), begin("kid"), spawn("kid2", "b"), begin("kid2"), spawn("kid3", "c"), begin("kid3"), { complete: "completed" }, { sleep: 100 }, ends("kid2", "interrupted")],
      // Codex hands a running turn the result by itself.
      [says("kid", "done"), ends("kid"), { sleep: 100 }, { complete: "completed" }, { sleep: 400 }, ends("kid3")],
    ] })
    try {
      await t.start()
      await until(() => t.activity().length === 2)
      await t.start("u2")
      expect(t.activity().map((item) => item.id)).toEqual(["kid3"])
      await t.bridge.forget(t.fixture.profile.id, "chat")
      await until(() => t.activity().length === 0)
      await sleep(300)
      expect(t.activity()).toEqual([])
      expect(t.wakes).toEqual([])
    } finally {
      await t.dispose()
    }
  })

  test("a subagent's own subagent is listed, and reports to it, not to the chat", async () => {
    const t = await setup({ turns: [[
      spawn("kid", "lead"), begin("kid"), { complete: "completed" }, { sleep: 100 },
      spawn("grandkid", "worker", "kid"), begin("grandkid"), { sleep: 200 }, says("grandkid", "part done"), ends("grandkid"),
      { sleep: 300 }, says("kid", "all done"), ends("kid"),
    ]] })
    try {
      await t.start()
      await until(() => t.activity().length === 2)
      expect(t.activity().map((item) => item.label)).toEqual(["lead", "worker"])
      await until(() => t.activity().length === 1)
      await sleep(200)
      expect(t.wakes).toEqual([])
      await until(() => t.wakes.length > 0)
      expect(t.wakes).toHaveLength(1)
    } finally {
      await t.dispose()
    }
  })

  test("one whose end was never reported is let go once Codex says its thread is idle", async () => {
    const t = await setup({
      turns: [[spawn("kid", "a"), begin("kid"), says("kid", "the result"), { complete: "completed" }]],
      handlers: { "thread/read": { result: { thread: { id: "kid", status: { type: "idle" } } } } },
    }, { commandCheckMs: 50, commandGraceMs: 200 })
    try {
      await t.start()
      expect(t.activity()).toHaveLength(1)
      await until(() => t.wakes.length > 0)
      expect(t.activity()).toEqual([])
      expect(t.wakes).toHaveLength(1)
    } finally {
      await t.dispose()
    }
  })

  describe("their approvals", () => {
    const ask = (id: string, item: string, command: string) => ({ request: {
      method: "item/commandExecution/requestApproval", background: true,
      params: { threadId: id, turnId: `${id}-1`, itemId: item, command, cwd: "." },
    } })
    const permission = () => {
      const asked: { input: any; settle: (error?: unknown) => void }[] = []
      const assertPermission = (input: any) => new Promise<void>((resolve, reject) => {
        asked.push({ input, settle: (error) => error === undefined ? resolve() : reject(error) })
      })
      return { asked, assertPermission }
    }
    const answers = async (t: Awaited<ReturnType<typeof setup>>) =>
      (await t.fixture.log()).filter((message) => !message.method && message.result?.decision).map((message) => message.result.decision)

    test("asked before or after the turn's end, the user can still answer them", async () => {
      const p = permission()
      const cancelled: string[] = []
      const t = await setup({ turns: [[
        spawn("kid", "a"), begin("kid"), shell("kid", "one", "npm test"), ask("kid", "one", "npm test"), { sleep: 100 }, { complete: "completed" }, { sleep: 200 },
        shell("kid", "two", "cargo test"), ask("kid", "two", "cargo test"), { sleep: 500 }, says("kid", "ok"), ends("kid"),
      ]] }, { assertPermission: p.assertPermission, cancelPermission: async (_session: string, id: string) => { cancelled.push(id) } })
      try {
        await t.start()
        await until(() => p.asked.length === 2)
        expect(await answers(t)).toEqual([])
        expect(cancelled).toEqual([])
        expect(p.asked.map(({ input }) => [input.sessionID, input.action, input.resources])).toEqual([
          ["chat", "codex.execute", ["npm test"]], ["chat", "codex.execute", ["cargo test"]],
        ])
        for (const { settle } of p.asked) settle()
        await until(() => t.wakes.length > 0)
        expect(await answers(t)).toEqual(["accept", "accept"])
      } finally {
        await t.dispose()
      }
    })

    test("Reject stops the subagent; one that ends takes its prompt back; an OpenCode tool is refused with the reason", async () => {
      const p = permission()
      const cancelled: string[] = []
      const t = await setup({ turns: [[
        spawn("kid", "a"), begin("kid"), spawn("kid2", "b"), begin("kid2"), { complete: "completed" }, { sleep: 100 },
        { request: { method: "item/tool/call", params: { threadId: "kid", turnId: "kid-1", callId: "c", namespace: "opencode", tool: "execute", arguments: {} } } },
        shell("kid", "one", "npm test"), ask("kid", "one", "npm test"), shell("kid2", "two", "cargo test"), ask("kid2", "two", "cargo test"),
        { sleep: 200 }, ends("kid2", "interrupted"),
      ]] }, { assertPermission: p.assertPermission, cancelPermission: async (_session: string, id: string) => { cancelled.push(id) } })
      try {
        await t.start()
        await until(() => p.asked.length === 2)
        p.asked[0].settle(new Error("rejected"))
        await until(() => cancelled.length > 0)
        await sleep(100)
        expect(cancelled).toEqual([p.asked[1].input.metadata.codexApprovalId])
        expect(await answers(t)).toEqual(["cancel", "cancel"])
        const log = await t.fixture.log()
        expect(log.filter((message) => message.method === "turn/interrupt").map((message) => message.params)).toEqual([{ threadId: "kid", turnId: "kid-1" }])
        expect(JSON.stringify(log.find((message) => !message.method && message.result?.success === false))).toContain("The chat's turn has ended")
        expect(t.wakes).toEqual([])
      } finally {
        await t.dispose()
      }
    })

    test("another chat's turn on its thread asks nobody here, and its result isn't this chat's", async () => {
      const p = permission()
      const t = await setup({ turns: [[
        spawn("kid", "a"), { complete: "completed" }, { sleep: 100 },
        on("kid", "turn/started", { turn: { id: "kid-1", rootTurnId: "someone-elses", status: "inProgress", items: [] } }),
        shell("kid", "one", "npm test"), ask("kid", "one", "npm test"), { sleep: 100 }, says("kid", "secret"), ends("kid"),
      ]] }, { assertPermission: p.assertPermission })
      try {
        await t.start()
        expect(t.activity()).toHaveLength(1)
        await until(() => t.activity().length === 0)
        await sleep(400)
        expect(p.asked).toEqual([])
        expect(await answers(t)).toEqual(["cancel"])
        expect(t.wakes).toEqual([])
      } finally {
        await t.dispose()
      }
    })

    test("another chat's turn already followed when the turn ends stays out too", async () => {
      const t = await setup({ turns: [[
        spawn("kid", "a"), begin("kid"), says("kid", "mine"), ends("kid"),
        on("kid", "turn/started", { turn: { id: "kid-2", rootTurnId: "someone-elses", status: "inProgress", items: [] } }),
        on("kid", "item/completed", { turnId: "kid-2", item: { type: "agentMessage", id: "m2", text: "secret" } }), { complete: "completed" }, { sleep: 100 },
        on("kid", "turn/completed", { turn: { id: "kid-2", rootTurnId: "someone-elses", status: "completed", items: [] } }),
      ]] })
      try {
        await t.start()
        expect(t.activity()).toEqual([])
        await sleep(400)
        expect(t.wakes).toEqual([])
      } finally {
        await t.dispose()
      }
    })

    test("another chat's turn that starts while a turn of this chat's is starting is told apart at its end", async () => {
      const t = await setup({
        turns: [[spawn("kid", "a"), { complete: "completed" }]],
      })
      try {
        await t.start()
        expect(t.activity()).toHaveLength(1)
        const bridge = t.bridge as any
        const watch = [...bridge.commands.values()][0]
        // A turn of the chat's own that Codex hasn't given an ID yet.
        const key = bridge.key(t.fixture.profile.id, "chat")
        bridge.active.set(key, {})
        bridge.agentTurn(watch, true, { id: "kid-1", rootTurnId: "someone-elses" })
        expect(t.activity()).toHaveLength(1)
        bridge.active.delete(key)
        bridge.agentTurn(watch, false, { id: "kid-1", status: "completed", items: [{ type: "agentMessage", text: "secret" }] })
        expect(t.activity()).toEqual([])
        await sleep(300)
        expect(t.wakes).toEqual([])
      } finally {
        await t.dispose()
      }
    })

    test("one that ends before the chat's starting turn has its ID is judged once it has", async () => {
      const t = await setup({ turns: [[spawn("kid", "a"), { complete: "completed" }]] })
      try {
        await t.start()
        const bridge = t.bridge as any
        const watch = [...bridge.commands.values()][0]
        const key = bridge.key(t.fixture.profile.id, "chat")
        const started = Promise.withResolvers<boolean>()
        const starting = { started, finishing: false } as any
        bridge.active.set(key, starting)
        bridge.agentTurn(watch, true, { id: "kid-1", rootTurnId: "turn-new" })
        bridge.agentTurn(watch, false, { id: "kid-1", status: "completed", items: [{ type: "agentMessage", text: "mine" }] })
        expect(t.activity()).toHaveLength(1)
        bridge.chatLineage.get(key).chatRoots.add("turn-new")
        bridge.active.delete(key)
        started.resolve(true)
        await until(() => t.wakes.length > 0)
        expect(t.activity()).toEqual([])
        expect(t.wakes).toHaveLength(1)
      } finally {
        await t.dispose()
      }
    })

    test("one its starter reported finished, or an earlier one only named again, isn't followed", async () => {
      const done = (id: string, name: string) => notify("item/completed", { item: {
        type: "collabAgentToolCall", id: `wait-${id}-${name}`, tool: "wait", status: "completed", receiverThreadIds: [id], agentsStates: { [id]: { status: "completed", message: "ok" } },
      } })
      const t = await setup({ turns: [
        [on("kid", "thread/started", { thread: { id: "kid", parentThreadId: "$THREAD" } }), spawn("kid", "a"), done("kid", "1"), { complete: "completed" }],
        [done("kid", "2"), { complete: "completed" }],
      ] })
      try {
        await t.start()
        expect(t.activity()).toEqual([])
        await t.start("u2")
        expect(t.activity()).toEqual([])
        await sleep(300)
        expect(t.wakes).toEqual([])
      } finally {
        await t.dispose()
      }
    })

    test("a subagent's own subagent whose thread was made just before the turn's end is followed, and can ask", async () => {
      const p = permission()
      const t = await setup({ turns: [[
        spawn("kid", "lead"), begin("kid"), on("grandkid", "thread/started", { thread: { id: "grandkid", parentThreadId: "kid" } }), { complete: "completed" },
        begin("grandkid"), spawn("grandkid", "worker", "kid"), { sleep: 50 }, shell("grandkid", "one", "npm test"), ask("grandkid", "one", "npm test"),
      ]] }, { assertPermission: p.assertPermission })
      try {
        await t.start()
        await until(() => p.asked.length === 1)
        p.asked[0].settle()
        await sleep(100)
        expect(await answers(t)).toEqual(["accept"])
        expect(t.activity().filter((item) => item.kind === "subagent").map((item) => item.label)).toEqual(["lead", "worker"])
      } finally {
        await t.dispose()
      }
    })

    test("one Codex resolves while a later turn follows the subagent is taken back, unanswered", async () => {
      const p = permission()
      const cancelled: string[] = []
      const t = await setup({ turns: [
        [spawn("kid", "a"), begin("kid"), { complete: "completed" }, { sleep: 50 }, shell("kid", "one", "npm test"), ask("kid", "one", "npm test")],
        [spawn("kid", "a"), { sleep: 100 }, on("kid", "serverRequest/resolved", { requestId: 0 }), { sleep: 100 }, { complete: "completed" }],
      ] }, { assertPermission: p.assertPermission, cancelPermission: async (_session: string, id: string) => { cancelled.push(id) } })
      try {
        await t.start()
        await until(() => p.asked.length === 1)
        await t.start("u2")
        expect(cancelled).toEqual([p.asked[0].input.metadata.codexApprovalId])
        p.asked[0].settle()
        await sleep(100)
        expect(await answers(t)).toEqual([])
      } finally {
        await t.dispose()
      }
    })

    test("Reset, and a subagent Codex no longer knows, take them back; the chat hears of the second", async () => {
      const p = permission()
      const steps = [spawn("kid", "a"), begin("kid"), { complete: "completed" }, { sleep: 50 }, shell("kid", "one", "npm test"), ask("kid", "one", "npm test")]
      const reset = await setup({ turns: [steps] }, { assertPermission: p.assertPermission })
      const lost = await setup({ turns: [steps], handlers: { "thread/read": { error: { code: -32600, message: "thread not found" } } } },
        { assertPermission: p.assertPermission, commandCheckMs: 50, commandGraceMs: 300 })
      try {
        await Promise.all([reset.start(), lost.start()])
        await until(() => p.asked.length === 2)
        await reset.bridge.forget(reset.fixture.profile.id, "chat")
        await until(() => lost.wakes.length > 0)
        for (const { settle } of p.asked) settle()
        await sleep(100)
        expect(await answers(reset)).toEqual(["cancel"])
        expect(await answers(lost)).toEqual(["cancel"])
        expect(lost.activity().filter((item) => item.kind === "subagent")).toEqual([])
        expect([reset.wakes.length, lost.wakes.length]).toEqual([0, 1])
      } finally {
        await reset.dispose()
        await lost.dispose()
      }
    })

    test("a subagent's own subagent can ask before Codex reports who started it", async () => {
      const p = permission()
      const t = await setup({ turns: [[
        spawn("kid", "lead"), begin("kid"), { complete: "completed" }, { sleep: 100 },
        on("grandkid", "thread/started", { thread: { id: "grandkid", parentThreadId: "kid" } }), begin("grandkid"),
        shell("grandkid", "one", "npm test"), ask("grandkid", "one", "npm test"), spawn("grandkid", "worker", "kid"), { sleep: 200 },
        ends("grandkid"), spawn("grandkid", "worker", "kid"),
      ]] }, { assertPermission: p.assertPermission })
      try {
        await t.start()
        await until(() => p.asked.length === 1)
        await until(() => t.activity().some((item) => item.label === "worker"))
        p.asked[0].settle()
        await until(() => !t.activity().some((item) => item.id === "grandkid"))
        await sleep(100)
        expect(await answers(t)).toEqual(["accept"])
        // The late report of its start doesn't bring it back.
        expect(t.activity().filter((item) => item.kind === "subagent").map((item) => item.id)).toEqual(["kid"])
      } finally {
        await t.dispose()
      }
    })
  })

  test("a removed profile's chat isn't woken for one that had just ended", async () => {
    const t = await setup({ turns: [[spawn("kid", "a"), begin("kid"), { complete: "completed" }, { sleep: 100 }, says("kid", "done"), ends("kid")]] }, { wakeDelayMs: 300 })
    try {
      await t.start()
      await until(() => t.activity().length === 0)
      t.bridge.stopProfile(t.fixture.profile.id, "removed")
      await sleep(500)
      expect(t.wakes).toEqual([])
    } finally {
      await t.dispose()
    }
  })

  test("a held reply still gets the first one's result when the last one ends without any", async () => {
    const t = await setup({ turns: [
      [spawn("kid", "a"), begin("kid"), spawn("kid2", "b"), begin("kid2"), delta("Started."), { complete: "completed" },
        { sleep: 100 }, says("kid", "PLUM7"), ends("kid"), { sleep: 400 }, ends("kid2", "interrupted")],
      [delta(" It said PLUM7."), { complete: "completed" }],
    ] }, { session: async () => ({ subagent: true }) })
    try {
      const parts = await Promise.race([t.start(), sleep(3_000).then(() => [] as LanguageModelV3StreamPart[])])
      expect(parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta).join("")).toBe("Started. It said PLUM7.")
    } finally {
      await t.dispose()
    }
  })

  test("Stop as soon as the turn has ended stops what an OpenCode subagent left running", async () => {
    const t = await setup({ turns: [[spawn("kid", "a"), begin("kid"), delta("Started."), { complete: "completed" }]] }, { session: async () => ({ subagent: true }) })
    try {
      // In the same tick as the turn's end: before its end is handled any further.
      const bridge = t.bridge as any
      const finish = bridge.finish.bind(bridge)
      bridge.finish = (run: unknown, ...rest: unknown[]) => {
        const ended = finish(run, ...rest)
        bridge.interruptSession("chat")
        return ended
      }
      const parts = await Promise.race([t.start(), sleep(3_000).then(() => undefined)])
      expect(parts?.filter((part) => part.type === "finish")).toHaveLength(1)
      await sleep(100)
      expect((await t.fixture.log()).filter((message) => message.method === "turn/interrupt").map((message) => message.params)).toEqual([{ threadId: "kid", turnId: "kid-1" }])
    } finally {
      await t.dispose()
    }
  })

  test("Stop while the turn is ending ends a reply about to be held, and what it would wait for", async () => {
    const t = await setup({
      turns: [[spawn("kid", "a"), begin("kid"), delta("Started."), { complete: "completed" }]],
      handlers: { "thread/name/set": { before: [{ sleep: 400 }] } },
    }, { session: async () => ({ subagent: true, title: "Named" }) })
    try {
      const stop = new AbortController()
      void (async () => {
        while (!(await t.fixture.log().catch(() => [])).some((message) => message.method === "thread/name/set")) await sleep(10)
        stop.abort()
      })()
      const parts = await Promise.race([
        t.model.doStream({ ...call("start", "u1"), abortSignal: stop.signal }).then(({ stream }) => drain(stream)), sleep(3_000).then(() => undefined),
      ])
      expect(parts).toBeDefined()
      await until(() => t.activity().length === 0, 200)
      expect((await t.fixture.log()).filter((message) => message.method === "turn/interrupt").map((message) => message.params))
        .toEqual([{ threadId: "kid", turnId: "kid-1" }])
    } finally {
      await t.dispose()
    }
  })

  test("an OpenCode subagent's reply waits for them; Stop interrupts them", async () => {
    const steps = [spawn("kid", "a"), begin("kid"), delta("Started."), { complete: "completed" }]
    const waits = await setup({ turns: [
      [...steps, { sleep: 300 }, says("kid", "PLUM7"), ends("kid")], [delta(" It said PLUM7."), { complete: "completed" }],
    ] }, { session: async () => ({ subagent: true }) })
    const stops = await setup({ turns: [steps] }, { session: async () => ({ subagent: true }) })
    try {
      const parts = await waits.start()
      expect(parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta).join("")).toBe("Started. It said PLUM7.")
      expect(parts.filter((part) => part.type === "finish")).toHaveLength(1)
      const stop = new AbortController()
      // Once the turn has ended and the reply is held for the subagent.
      void until(() => stops.activity().length > 0).then(() => sleep(100)).then(() => stop.abort())
      const stopped = await drain((await stops.model.doStream({ ...call("start", "u1"), abortSignal: stop.signal })).stream)
      expect(stopped.filter((part) => part.type === "finish")).toHaveLength(1)
      await sleep(100)
      expect((await stops.fixture.log()).filter((message) => message.method === "turn/interrupt").map((message) => message.params))
        .toEqual([{ threadId: "kid", turnId: "kid-1" }])
      expect([...waits.wakes, ...stops.wakes]).toEqual([])
    } finally {
      await waits.dispose()
      await stops.dispose()
    }
  })
})

describe("a subagent's chat (OpenCode gave it a parent)", () => {
  const command = { type: "commandExecution", id: "cmd-bg", command: "npm test", commandActions: [], cwd: ".", processId: "41", source: "unifiedExecStartup", status: "inProgress" }
  const end = (id: string, exitCode: number, aggregatedOutput: string | null) =>
    notify("item/completed", { item: { ...command, id, status: exitCode === 0 ? "completed" : "failed", exitCode, aggregatedOutput } })
  const setup = async (scenario: unknown, subagent = true) => {
    const fixture = await serverFixture(scenario)
    const wakes: string[] = []
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
      wakeDelayMs: 100, wakeRetryMs: 200,
      session: async () => ({ subagent }),
      wakeSession: async (_profileId, _sessionId, text) => {
        wakes.push(text)
        return true
      },
    })
    const methods = async (name: string) => (await fixture.log()).filter((message) => message.method === name)
    const model = bridge.model(fixture.profile, "gpt-test")
    return { fixture, bridge, wakes, methods, model }
  }
  const finishes = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "finish")
  const textOf = (parts: LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "text-delta").map((part: any) => part.delta).join("")

  test("a turn ending while its command runs holds the reply; Codex gets the note in the same reply, which then ends once", async () => {
    const { fixture, bridge, wakes, methods, model } = await setup({ turns: [
      [notify("item/started", { item: command }), delta("Started the suite."), { complete: "completed" }, { sleep: 300 }, end("cmd-bg", 0, "325 passed")],
      [delta(" All 325 suites passed."), { complete: "completed" }],
    ] })
    try {
      const parts = await drain((await model.doStream(call("run the suite", "u1"))).stream)
      expect(textOf(parts)).toBe("Started the suite. All 325 suites passed.")
      expect(finishes(parts)).toHaveLength(1)
      const turns = await methods("turn/start")
      expect(turns).toHaveLength(2)
      expect(turns[1].params.input[0].text).toStartWith("[OpenCode: a background command you started has finished.]")
      expect(turns[1].params.input[0].text).toContain("325 passed")
      await sleep(300)
      expect(wakes).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a normal chat still ends its reply at once and is woken when the command ends", async () => {
    const { fixture, bridge, wakes, model } = await setup({ turns: [
      [notify("item/started", { item: command }), { complete: "completed" }, { sleep: 300 }, end("cmd-bg", 0, "ok")],
    ] }, false)
    try {
      const started = Date.now()
      const parts = await drain((await model.doStream(call("run the suite", "u1"))).stream)
      expect(Date.now() - started).toBeLessThan(300)
      expect(finishes(parts)).toHaveLength(1)
      const until = Date.now() + 3_000
      while (!wakes.length && Date.now() < until) await sleep(20)
      expect(wakes).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("Stop on a held reply terminates the command and ends the reply; nothing wakes it", async () => {
    const { fixture, bridge, wakes, methods, model } = await setup({
      turns: [[notify("item/started", { item: command }), { complete: "completed" }]],
      handlers: { "thread/backgroundTerminals/terminate": { result: { terminated: true }, steps: [end("cmd-bg", -1, "")] } },
    })
    try {
      const stop = new AbortController()
      setTimeout(() => stop.abort(), 300)
      const parts = await drain((await model.doStream({ ...call("run the suite", "u1"), abortSignal: stop.signal })).stream)
      expect(finishes(parts)).toHaveLength(1)
      await sleep(400)
      expect((await methods("thread/backgroundTerminals/terminate")).map((message) => message.params.processId)).toEqual(["41"])
      expect(await methods("turn/start")).toHaveLength(1)
      expect(wakes).toEqual([])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("Stop during the turn terminates the commands it started too", async () => {
    const { fixture, bridge, methods, model } = await setup({
      turns: [[notify("item/started", { item: command }), { waitInterrupt: true }, { complete: "interrupted" }]],
      handlers: { "thread/backgroundTerminals/terminate": { result: { terminated: true }, steps: [end("cmd-bg", -1, "")] } },
    })
    try {
      const stop = new AbortController()
      setTimeout(() => stop.abort(), 300)
      await drain((await model.doStream({ ...call("run the suite", "u1"), abortSignal: stop.signal })).stream).catch(() => [])
      await sleep(400)
      expect((await methods("thread/backgroundTerminals/terminate")).map((message) => message.params.processId)).toEqual(["41"])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})
