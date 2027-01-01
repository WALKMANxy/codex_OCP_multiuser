import { describe, expect, test } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { CodexBridge } from "../src/codex-bridge.js"
import { mcpQuestions } from "../src/question-bridge.js"
import { endedToolMessage, snapshotTools, TOOL_RESULT_LOST, transcriptToolResults } from "../src/tool-relay.js"
import { rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serverFixture } from "./server-fixture.js"

const tools: LanguageModelV3CallOptions["tools"] = ["execute", "bash", "question", "session_move", "mcp.example"].map((name) => ({
  type: "function", name, inputSchema: { type: "object" },
}))
const call = (id: string, text: string): LanguageModelV3CallOptions => ({
  headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id },
  prompt: [{ role: "user", content: [{ type: "text", text }] }],
  tools,
})
const request = (tool = "execute", callId = "tool-1", background = false) => ({
  request: { method: "item/tool/call", background, params: { threadId: "$THREAD", turnId: "$TURN", callId, namespace: "opencode", tool, arguments: { code: "return 1" } } },
})
const delta = (text: string) => ({
  notify: { method: "item/agentMessage/delta", params: { threadId: "$THREAD", turnId: "$TURN", itemId: "reply", delta: text } },
})
const resume = (initial: LanguageModelV3CallOptions, id: string, text = "tool output", error = false): LanguageModelV3CallOptions => ({
  ...initial,
  prompt: [
    ...initial.prompt,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "execute", input: {} }] },
    { role: "tool", content: [
      { type: "tool-result", toolCallId: id, toolName: "execute", output: { type: error ? "error-text" : "text", value: text } },
    ] },
  ],
})

async function drain(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test("dynamic tools use real OpenCode tool calls and continue a single Codex turn across several steps", async () => {
  const fixture = await serverFixture({ turns: [[request(), request("mcp_example", "tool-2"), delta("finished"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "Run a tool")
    const first = await drain((await model.doStream(initial)).stream)
    expect(first.find((part) => part.type === "tool-call")).toMatchObject({ toolName: "execute", toolCallId: "tool-1", input: '{"code":"return 1"}' })
    expect(first.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
    const secondOptions = resume(initial, "tool-1", "first result")
    const second = await drain((await model.doStream(secondOptions)).stream)
    expect(second.find((part) => part.type === "tool-call")).toMatchObject({ toolName: "mcp.example", toolCallId: "tool-2" })
    const third = await drain((await model.doStream(resume(secondOptions, "tool-2", "denied", true))).stream)
    expect(third.find((part) => part.type === "text-delta")).toMatchObject({ delta: "finished" })
    const log = await fixture.log()
    const dynamic = log.find((message) => message.method === "thread/start")?.params.dynamicTools
    expect(dynamic[0].name).toBe("opencode")
    expect(dynamic[0].tools.map((tool: { name: string }) => tool.name)).toEqual(["execute", "mcp_example", "question"])
    expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
    expect(log.filter((message) => message.result?.contentItems).map((message) => message.result)).toEqual([
      { success: true, contentItems: [{ type: "inputText", text: "first result" }] },
      { success: false, contentItems: [{ type: "inputText", text: "denied" }] },
    ])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a thread started with OpenCode tools on but none to offer reads as without them (Reset hint)", async () => {
  const fixture = await serverFixture({ turns: [[{ complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true }),
  })
  try {
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream({ ...call("u1", "one"), tools: [] })).stream)
    expect(await bridge.threadCodeMode(fixture.profile.id, "chat")).toBe(false)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("mode toggle preserves the thread's registered tools until reset; step limit rejects calls without dispatch", async () => {
  const fixture = await serverFixture({ turns: [
    [request(), { complete: "completed" }],
    [request(), { complete: "completed" }],
    [request(), { complete: "completed" }],
  ] })
  let codeMode = true
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const first = call("u1", "one")
    await drain((await model.doStream(first)).stream)
    await drain((await model.doStream(resume(first, "tool-1"))).stream)
    codeMode = false
    expect(await bridge.threadCodeMode(fixture.profile.id, "chat")).toBe(true)
    const second = { ...call("u2", "two"), toolChoice: { type: "none" as const } }
    expect((await drain((await model.doStream(second)).stream)).some((part) => part.type === "tool-call")).toBe(false)
    await bridge.forget(fixture.profile.id, "chat")
    const third = await drain((await model.doStream(call("u3", "three"))).stream)
    expect(third.some((part) => part.type === "tool-call")).toBe(false)
    expect(await bridge.threadCodeMode(fixture.profile.id, "chat")).toBe(false)
    const setups = (await fixture.log()).filter((message) => message.method === "thread/start")
    expect(setups[0].params.dynamicTools).toBeDefined()
    expect(setups[1].params.dynamicTools).toBeUndefined()
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Codex native questions use OpenCode's question tool even with dynamic discovery off", async () => {
  const fixture = await serverFixture({ turns: [[
    { request: { method: "item/tool/requestUserInput", params: {
      threadId: "$THREAD", turnId: "$TURN", itemId: "questions",
      questions: [{ id: "color", header: "Color", question: "Pick a color", isOther: false, isSecret: false, options: [{ label: "Blue", description: "" }] }],
    } } },
    delta("thank you"), { complete: "completed" },
  ]] })
  const actions: string[] = []
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false }),
    assertPermission: async (input) => { actions.push(input.action) },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "Ask a question")
    const first = await drain((await model.doStream(initial)).stream)
    const tool = first.find((part) => part.type === "tool-call")
    if (!tool || tool.type !== "tool-call") throw new Error("Missing question tool call")
    expect(tool.toolName).toBe("question")
    await drain((await model.doStream(resume(initial, tool.toolCallId,
      'User has answered your questions: "Pick a color"="Blue". You can now continue with the user\'s answers in mind.'))).stream)
    expect(actions).toEqual(["codex.question"])
    expect((await fixture.log()).find((message) => message.result?.answers)?.result.answers).toEqual({ color: { answers: ["Blue"] } })
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a tool timeout settles the server request; a late continuation receives buffered final output", async () => {
  const fixture = await serverFixture({ turns: [[request(), delta("after timeout"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    toolTimeoutMs: 120,
  })
  const ended = Promise.withResolvers<void>()
  fixture.manager.subscribe({
    notification: (_, __, method) => { if (method === "turn/completed") ended.resolve() },
  })
  try {
    const initial = call("u1", "use tool")
    const model = bridge.model(fixture.profile, "gpt-test")
    expect((await drain((await model.doStream(initial)).stream)).at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
    await ended.promise
    const final = await drain((await model.doStream(resume(initial, "tool-1"))).stream)
    expect(final.find((part) => part.type === "text-delta")).toMatchObject({ delta: "after timeout" })
    const responses = (await fixture.log()).filter((message) => message.result?.contentItems)
    expect(responses.map((message) => message.result)).toEqual([
      { success: false, contentItems: [{ type: "inputText", text: "The OpenCode tool timed out." }] },
    ])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("input admitted at a tool boundary falls back to one follow-up when Codex refuses steering", async () => {
  const fixture = await serverFixture({
    handlers: { "turn/steer": { error: { code: -32600, message: "Invalid request", data: { activeTurnNotSteerable: {} } } } },
    turns: [[request(), delta("original"), { complete: "completed" }], [delta("follow-up"), { complete: "completed" }]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const initial = call("u1", "use tool")
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(initial)).stream)
    const next = resume(initial, "tool-1")
    next.headers = { ...next.headers, "x-opencode-user-message-id": "u2" }
    next.prompt.push({ role: "user", content: [{ type: "text", text: "follow up" }] })
    const final = await drain((await model.doStream(next)).stream)
    expect(final.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["original", "follow-up"])
    expect(final.filter((part) => part.type === "finish")).toHaveLength(1)
    const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
    expect(turns.map((message) => [message.params.threadId, message.params.clientUserMessageId])).toEqual([["thread-1", "u1"], ["thread-1", "u2"]])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a message delivered as the turn ends is started as a follow-up, even when the turn ends before Codex answers its steer", async () => {
  const fixture = await serverFixture({
    // The turn completes first, then the steer is refused for want of an active turn.
    handlers: { "turn/steer": { before: [{ complete: "completed" }], error: { code: -32600, message: "no active turn matching expected turn" } } },
    turns: [[request()], [delta("follow-up"), { complete: "completed" }]],
  })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const initial = call("u1", "use tool")
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(initial)).stream)
    const next = resume(initial, "tool-1")
    next.headers = { ...next.headers, "x-opencode-user-message-id": "u2" }
    next.prompt.push({ role: "user", content: [{ type: "text", text: "follow up" }] })
    const final = await drain((await model.doStream(next)).stream)
    expect(final.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["follow-up"])
    expect(final.filter((part) => part.type === "finish")).toHaveLength(1)
    const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
    expect(turns.map((message) => [message.params.threadId, message.params.clientUserMessageId])).toEqual([["thread-1", "u1"], ["thread-1", "u2"]])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a message delivered at a tool step reaches Codex though OpenCode's last-step reminder follows it", async () => {
  const fixture = await serverFixture({ turns: [[request(), { sleep: 100 }, delta("done"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  const tag = (id: string) => ({ codexMultiuser: { messageId: id } })
  try {
    const initial = call("u1", "use tool")
    initial.prompt = [{ ...initial.prompt[0], providerOptions: tag("u1") } as typeof initial.prompt[number]]
    const model = bridge.model(fixture.profile, "gpt-test")
    await drain((await model.doStream(initial)).stream)
    const next = resume(initial, "tool-1")
    next.headers = { ...next.headers, "x-opencode-user-message-id": "u2" }
    next.prompt.push(
      { role: "user", content: [{ type: "text", text: "also this" }], providerOptions: tag("u2") },
      // OpenCode's reminder on a run's last step comes after everything else (llm.ts).
      { role: "assistant", content: [{ type: "text", text: "CRITICAL - MAXIMUM STEPS REACHED" }] },
    )
    await drain((await model.doStream(next)).stream)
    const steers = (await fixture.log()).filter((message) => message.method === "turn/steer")
    expect(steers.map((message) => [message.params.clientUserMessageId, message.params.input])).toEqual([["u2", [{ type: "text", text: "also this", text_elements: [] }]]])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("MCP forms translate labels, multiselect and primitive values back into typed answers", () => {
  const plan = mcpQuestions({
    type: "object", required: ["choice", "many", "count", "enabled"],
    properties: {
      choice: { type: "string", oneOf: [{ title: "Friendly", const: "raw-value" }] },
      many: { type: "array", items: { anyOf: [{ title: "Two, three", const: "pair" }, { title: "One", const: "single" }] } },
      count: { type: "integer", minimum: 1, maximum: 3 },
      enabled: { type: "boolean" },
    },
  })
  expect(plan?.questions[0].options[0].label).toBe("Friendly")
  expect(plan?.reply({ type: "json", value: { answers: [["Friendly"], ["Two, three", "One"], ["2"], ["true"]] } })).toEqual({
    action: "accept", content: { choice: "raw-value", many: ["pair", "single"], count: 2, enabled: true }, _meta: null,
  })
  expect(plan?.reply({ type: "json", value: { answers: [["Friendly"], ["One"], ["10"], ["true"]] } })).toEqual({
    action: "cancel", content: null, _meta: null,
  })
})

test("interrupt between tool steps cancels the pending call and does not swallow the next user message", async () => {
  const fixture = await serverFixture({ turns: [
    [request(), { waitInterrupt: true }, { complete: "interrupted" }],
    [delta("next turn"), { complete: "completed" }],
  ] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const first = call("u1", "use tool")
    await drain((await model.doStream(first)).stream)
    bridge.interruptSession("chat")
    const next = resume(first, "tool-1", "cancelled", true)
    next.headers = { ...next.headers, "x-opencode-user-message-id": "u2" }
    next.prompt.push({ role: "user", content: [{ type: "text", text: "new request" }] })
    const result = await drain((await model.doStream(next)).stream)
    expect(result.find((part) => part.type === "text-delta")).toMatchObject({ delta: "next turn" })
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "turn/start")).toHaveLength(2)
    expect(log.find((message) => message.result?.success === false)?.result.contentItems[0].text).toBe("The Codex turn was interrupted.")
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("in Ask and Plan, state-changing relayed tools wait for a codex.tool grant; read-only ones and Auto do not", async () => {
  const fixture = await serverFixture({ turns: [
    [request("question", "q-1"), request("execute", "tool-1"), delta("done"), { complete: "completed" }],
    [request("execute", "tool-2"), delta("after deny"), { complete: "completed" }],
  ] })
  const asked: { action: string; resources: string[] }[] = []
  const grant = Promise.withResolvers<void>()
  let deny = false
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir },
    selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "plan" as const }),
    assertPermission: async (input) => {
      asked.push({ action: input.action, resources: input.resources })
      if (deny) throw { _tag: "Tool.Error", message: "not now" }
      return grant.promise
    },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "Use tools")
    // question is read-only: relayed at once, no grant asked.
    const first = await drain((await model.doStream(initial)).stream)
    expect(first.filter((part) => part.type === "tool-call").map((part) => part.type === "tool-call" && part.toolName)).toEqual(["question"])
    expect(asked).toEqual([])
    const afterQuestion = {
      ...initial,
      prompt: [...initial.prompt,
        { role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "q-1", toolName: "question", input: {} }] },
        { role: "tool" as const, content: [{ type: "tool-result" as const, toolCallId: "q-1", toolName: "question", output: { type: "text" as const, value: "ok" } }] },
      ],
    }
    const stream = (await model.doStream(afterQuestion)).stream
    const parts: LanguageModelV3StreamPart[] = []
    const reading = (async () => { for await (const part of stream) parts.push(part) })()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(asked).toEqual([{ action: "codex.tool", resources: ["execute"] }])
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    grant.resolve()
    await reading
    expect(parts.find((part) => part.type === "tool-call")).toMatchObject({ toolName: "execute", toolCallId: "tool-1" })
    await drain((await model.doStream(resume(afterQuestion, "tool-1"))).stream)
    // A declined grant answers Codex with a failure and never shows the call to OpenCode.
    deny = true
    const denied = await drain((await model.doStream(call("u2", "Again"))).stream)
    expect(denied.some((part) => part.type === "tool-call")).toBe(false)
    expect(denied.find((part) => part.type === "text-delta")).toMatchObject({ delta: "after deny" })
    const failures = (await fixture.log()).filter((message) => message.result?.success === false).map((message) => message.result.contentItems[0].text)
    expect(failures).toEqual(["OpenCode declined the execute tool: not now"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("the subagent tool tells Codex to delegate to named assistants through OpenCode, not their CLIs", () => {
  const { spec, names } = snapshotTools([
    { type: "function", name: "subagent", description: "Start a subagent.", inputSchema: { type: "object" } },
    { type: "function", name: "bash", description: "Native shell.", inputSchema: { type: "object" } },
  ] as any)
  expect(Object.keys(names)).toEqual(["subagent"])
  const description = spec?.tools[0]?.description ?? ""
  expect(description.startsWith("Start a subagent.")).toBe(true)
  expect(description).toContain("claude1")
  expect(description).toContain("<provider>/<modelID>")
  expect(description).toContain("Don't delegate by running their command-line tools")
  // Its result comes as a message (mid-turn too): Codex never sleeps or waits in its turn for it.
  expect(description).toContain("in this turn if you are still working, otherwise in a new turn")
  expect(description).toContain("don't wait with sleep or wait_agent")
})

describe("a compaction that drops the tool results from the next prompt never leaves the Codex turn waiting", () => {
  // After OpenCode compacts at the tool step boundary, the prompt is only the checkpoint summary.
  const compacted = (initial: LanguageModelV3CallOptions): LanguageModelV3CallOptions => ({
    ...initial,
    prompt: [{ role: "user", content: [{ type: "text", text: "<conversation-checkpoint>summary</conversation-checkpoint>" }] }],
  })
  const stored = (state: unknown) => [
    { type: "user", id: "u1", text: "use tool" },
    { type: "assistant", id: "a1", content: [{ type: "tool", id: "tool-1", name: "execute", state }] },
  ]
  const cases: [string, unknown, unknown][] = [
    ["a completed tool part is read back from the session",
      { status: "completed", input: {}, content: [{ type: "text", text: "from the session" }] },
      { success: true, contentItems: [{ type: "inputText", text: "from the session" }] }],
    ["a failed tool part returns its error",
      { status: "error", input: {}, error: { type: "unknown", message: "boom" } },
      { success: false, contentItems: [{ type: "inputText", text: "boom" }] }],
    ["a result that can't be found is answered as a failure",
      { status: "running", input: {}, metadata: {} },
      { success: false, contentItems: [{ type: "inputText", text: TOOL_RESULT_LOST }] }],
  ]
  test("the failure warns that the tool may already have run, so Codex doesn't blindly run it again", () => {
    expect(TOOL_RESULT_LOST).toMatch(/may already have run/)
    expect(TOOL_RESULT_LOST).not.toMatch(/run the tool again if/i)
  })
  for (const [name, event, reply] of [
    ["a result kept as its tool ended is used when OpenCode's stored context starts at the checkpoint",
      { status: "completed", result: { content: [{ type: "text", text: "as it ended" }] } }, { success: true, contentItems: [{ type: "inputText", text: "as it ended" }] }],
    ["so is its error", { status: "error", error: { message: "boom" } }, { success: false, contentItems: [{ type: "inputText", text: "boom" }] }],
  ] as [string, unknown, unknown][]) {
    test(name, async () => {
      const fixture = await serverFixture({ turns: [[request(), delta("continued"), { complete: "completed" }]] })
      const bridge = new CodexBridge(fixture.manager, {
        cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
        history: async () => [],
      })
      try {
        const model = bridge.model(fixture.profile, "gpt-test")
        const initial = call("u1", "use tool")
        const reader = (await model.doStream(initial)).stream.getReader()
        // The tool can end before the step that called it does.
        for (let captured = false; ;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "tool-call" && !captured) {
            captured = true
            bridge.captureToolResults("other-chat", [endedToolMessage({ id: "tool-1", status: "completed", result: { content: "not this chat's" } })])
            bridge.captureToolResults("chat", [endedToolMessage({ id: "tool-1", ...(event as object) })])
          }
        }
        await drain((await model.doStream(compacted(initial))).stream)
        expect((await fixture.log()).filter((message) => message.result?.contentItems).map((message) => message.result)).toEqual([reply])
      } finally {
        await bridge.dispose()
        await fixture.dispose()
      }
    })
  }
  for (const [name, state, reply] of cases) {
    test(name, async () => {
      const fixture = await serverFixture({ turns: [[request(), delta("continued"), { complete: "completed" }]] })
      const bridge = new CodexBridge(fixture.manager, {
        cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
        history: async () => stored(state),
      })
      try {
        const model = bridge.model(fixture.profile, "gpt-test")
        const initial = call("u1", "use tool")
        expect((await drain((await model.doStream(initial)).stream)).at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
        const next = await drain((await model.doStream(compacted(initial))).stream)
        expect(next.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["continued"])
        expect(next.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
        const log = await fixture.log()
        expect(log.filter((message) => message.result?.contentItems).map((message) => message.result)).toEqual([reply])
        expect(log.filter((message) => message.method === "turn/start" || message.method === "turn/steer")).toHaveLength(1)
      } finally {
        await bridge.dispose()
        await fixture.dispose()
      }
    })
  }
})

describe("tool steps report the usage Codex sends once their call's result is back", () => {
  const event = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "$THREAD", turnId: "$TURN", ...params } } })
  const usage = (inputTokens: number, outputTokens = 1) => event("thread/tokenUsage/updated", {
    tokenUsage: { last: { inputTokens, cachedInputTokens: 0, outputTokens, reasoningOutputTokens: 0 }, modelContextWindow: null },
  })
  const dynamic = (id: string) => event("item/started", { item: { type: "dynamicToolCall", id, namespace: "opencode", tool: "execute" } })
  const compaction = (method: string) => event(method, { item: { type: "contextCompaction", id: "cc" } })
  const total = (parts: LanguageModelV3StreamPart[]) => (parts.at(-1) as any).usage.inputTokens.total

  // What codex-cli 0.174 does: the request that calls a tool reports its usage only after the
  // tool's result is back, which is in OpenCode's next step. Each step reports the newest usage
  // not reported yet; the last step has its own request's.
  test("each tool step reports the usage that came in during it, and the last step its own", async () => {
    const fixture = await serverFixture({ turns: [[
      dynamic("tool-1"), request("execute", "tool-1"), usage(21_901, 43),
      dynamic("tool-2"), request("execute", "tool-2"), usage(21_974, 24),
      delta("done"), usage(22_028, 5), { complete: "completed" },
    ]] })
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      const initial = call("u1", "use tools")
      const first = await drain((await model.doStream(initial)).stream)
      const secondOptions = resume(initial, "tool-1")
      const second = await drain((await model.doStream(secondOptions)).stream)
      const third = await drain((await model.doStream(resume(secondOptions, "tool-2"))).stream)
      expect([first, second, third].map((parts) => parts.at(-1)?.type === "finish" && (parts.at(-1) as any).finishReason.unified))
        .toEqual(["tool-calls", "tool-calls", "stop"])
      expect([first, second, third].map(total)).toEqual([undefined, 21_901, 22_028 - 24]) // less the output that request read
      // Every request's output is counted once.
      expect([first, second, third].map((parts) => (parts.at(-1) as any).usage.outputTokens.total)).toEqual([undefined, 43, 29])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  // A compaction's own usage (the old context) and its zero-input snapshot are never a step's.
  const cases: [string, unknown[], number | undefined][] = [
    ["an earlier request's usage in the step", [usage(100), dynamic("tool-1")], 100],
    ["a compaction's usage and recomputed snapshot", [compaction("item/started"), usage(26_467), usage(0), compaction("item/completed"), dynamic("tool-1")], undefined],
    ["a zero-input snapshot after a compaction", [compaction("item/started"), usage(26_467), compaction("item/completed"), usage(0), dynamic("tool-1")], undefined],
  ]
  for (const [name, steps, expected] of cases) {
    test(name, async () => {
      const fixture = await serverFixture({ turns: [[...steps, request("execute", "tool-1", true), { waitInterrupt: true }, { complete: "interrupted" }]] })
      const bridge = new CodexBridge(fixture.manager, {
        cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
      })
      try {
        const first = await drain((await bridge.model(fixture.profile, "gpt-test").doStream(call("u1", "use tool"))).stream)
        expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
        expect(total(first)).toBe(expected)
      } finally {
        await bridge.dispose()
        await fixture.dispose()
      }
    })
  }
})

describe("OpenCode compacts in the middle of a Codex turn", () => {
  const event = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { threadId: "$THREAD", turnId: "$TURN", ...params } } })
  const usage = (inputTokens: number, outputTokens = 1) => event("thread/tokenUsage/updated", {
    tokenUsage: { last: { inputTokens, cachedInputTokens: inputTokens, outputTokens, reasoningOutputTokens: 0 }, modelContextWindow: null },
  })
  const dynamic = (id: string) => event("item/started", { item: { type: "dynamicToolCall", id, namespace: "opencode", tool: "execute" } })
  const ownCompaction = [event("item/started", { item: { type: "contextCompaction", id: "cc" } }), event("item/completed", { item: { type: "contextCompaction", id: "cc" } })]
  const sizeOf = (parts: LanguageModelV3StreamPart[]) => {
    const { inputTokens, outputTokens } = (parts.at(-1) as any).usage
    return inputTokens.total + outputTokens.total
  }
  const checkpoint = (summary: string, id?: string) => ({
    role: "user" as const,
    ...(id ? { providerOptions: { codexMultiuser: { messageId: id } } } : {}),
    content: [{ type: "text" as const, text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n<summary>${summary}</summary>\n</conversation-checkpoint>` }],
  })
  const run = async (steps: unknown[][], next: (bridge: CodexBridge, sizes: number[], log: () => Promise<any[]>) => Promise<void>, summaries = ["digest", "digest", "digest"], ids: string[] = []) => {
    const fixture = await serverFixture({
      turns: [[...steps.flatMap((step, i) => [...step, dynamic(`tool-${i}`), request("execute", `tool-${i}`)]), delta("done"), { complete: "completed" }]],
      handlers: { "thread/compact/start": { result: {}, steps: [{ notify: { method: "thread/compacted", params: { threadId: "$THREAD", turnId: "t" } } }] } },
    })
    let stored: any[] = []
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
      history: async () => stored,
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      const initial = call("u1", "use tools")
      const sizes = [sizeOf(await drain((await model.doStream(initial)).stream))]
      for (const i of steps.keys()) {
        // OpenCode's request after its compaction: the checkpoint, then the tool call it ran.
        const options = resume(initial, `tool-${i}`)
        options.prompt = [checkpoint(summaries[i], ids[i]), ...options.prompt.filter((message) => message.role === "assistant" || message.role === "tool")]
        sizes.push(sizeOf(await drain((await model.doStream(options)).stream)))
      }
      const threadId = (await fixture.log()).find((message) => message.method === "turn/start")?.params.threadId
      const after = call("u2", "and now?")
      after.prompt = [checkpoint(summaries[steps.length - 1], ids[steps.length - 1]), ...after.prompt.filter((message) => message.role === "user")]
      stored = [
        { type: "user", id: "u1", text: "use tools" },
        { type: "compaction", id: "cp", status: "completed", summary: summaries[steps.length - 1], metadata: { codexMultiuserCompaction: { profileId: fixture.profile.id, threadId } } },
        { type: "user", id: "u2", text: "and now?" },
      ]
      await drain((await model.doStream(after)).stream)
      await next(bridge, sizes, fixture.log)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  }
  const compactions = (log: any[]) => log.filter((message) => message.method === "thread/compact/start").length

  test("the size that set it off doesn't set off another one after every step; the next turn compacts", async () => {
    await run([[usage(221_000)], [usage(223_000)], [usage(224_000)]], async (_, sizes, log) => {
      expect(sizes[0]).toBe(221_001)
      for (const size of sizes.slice(1, 3)) {
        expect(size).toBeLessThan(219_000 - 20_000)
        expect(size).toBeGreaterThan(150_000)
      }
      expect(compactions(await log())).toBe(1)
    })
  })

  test("once Codex compacted itself the real size counts again, and the next turn doesn't compact again", async () => {
    await run([[usage(221_000)], [...ownCompaction, usage(30_000)], [usage(222_000)]], async (_, sizes, log) => {
      expect(sizes.slice(0, 3)).toEqual([221_001, 30_001, 222_001])
      expect(compactions(await log())).toBe(0)
    })
  })

  test("after its own compaction a turn that grows past the trigger again is handled like the first time", async () => {
    await run([[usage(221_000)], [...ownCompaction, usage(222_000)], [usage(223_000)]], async (_, sizes, log) => {
      expect(sizes[1]).toBe(222_001)
      expect(sizes[2]).toBeLessThan(219_000 - 20_000)
      expect(compactions(await log())).toBe(1)
    }, ["digest", "digest again", "digest again"])
  })

  test("a later checkpoint with the same summary (only tool calls since) is another one", async () => {
    await run([[usage(221_000)], [...ownCompaction, usage(222_000)], [usage(223_000)]], async (_, sizes, log) => {
      expect(sizes[2]).toBeLessThan(219_000 - 20_000)
      expect(compactions(await log())).toBe(1)
    }, ["digest", "digest", "digest"], ["cp1", "cp2", "cp2"])
  })

  test("a compaction set off by a size from before Codex compacted asks for no other", async () => {
    await run([[usage(221_000)], ownCompaction, [usage(40_000)]], async (_, sizes, log) => {
      expect(sizes[2]).toBe(40_001)
      expect(compactions(await log())).toBe(0)
    }, ["digest", "digest again", "digest again"])
  })
})

// Regression guard (passes on dev too): with no step open there is nothing to hand over, and the
// message must not be sent twice when it arrives after the tool result.
test("a message steered while the turn waits for a tool result arrives with the result and isn't steered twice", async () => {
  const fixture = await serverFixture({ turns: [[request(), delta("after"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tool")
    await drain((await model.doStream(initial)).stream)
    expect(await bridge.steerSession("chat", "inbox-1", "also this")).toBe(true)
    // OpenCode delivers the message at the tool step boundary, after the tool result.
    const next = resume(initial, "tool-1")
    next.headers = { ...next.headers, "x-opencode-user-message-id": "inbox-1" }
    next.prompt.push({ role: "user", content: [{ type: "text", text: "also this" }] })
    const rest = await drain((await model.doStream(next)).stream)
    expect(rest.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["after"])
    expect(rest.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "turn/steer")).toHaveLength(1)
    expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a compaction transcript's tool results are read in OpenCode's and the AI SDK's shapes", () => {
  const messages = [
    { role: "tool", content: [
      { type: "tool-result", id: "a", name: "skill", result: { type: "content", value: [{ type: "text", text: "body" }, { type: "file", uri: "file:///x.png", mime: "image/png" }] } },
      { type: "tool-result", id: "b", name: "skill", result: { type: "error", value: "denied" } },
      { type: "tool-result", toolCallId: "c", toolName: "skill", output: { type: "json", value: { ok: true } } },
      { type: "tool-result", id: "other", name: "skill", result: { type: "text", value: "not ours" } },
    ] },
  ]
  expect(Object.fromEntries(transcriptToolResults(messages, new Set(["a", "b", "c", "missing"])))).toEqual({
    a: { type: "content", value: [{ type: "text", text: "body" }, { type: "image-url", url: "file:///x.png" }] },
    b: { type: "error-text", value: "denied" },
    c: { type: "json", value: { ok: true } },
  })
})

test("an OpenCode tool call reaches OpenCode while a native command runs, and the step ends once that command settles", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "wait-for-done", commandActions: [], cwd: "." }
  const item = (method: string, value: unknown) => ({ notify: { method, params: { threadId: "$THREAD", turnId: "$TURN", item: value } } })
  // The native command only finishes after OpenCode ran the relayed tool (it needs that tool's work).
  const done = join(tmpdir(), `codex-relay-done-${process.pid}-${Date.now()}`)
  const fixture = await serverFixture({ turns: [[
    item("item/started", command), request("execute", "tool-1", true), { waitFile: done },
    item("item/completed", { ...command, status: "completed", exitCode: 0, aggregatedOutput: "done" }),
    { sleep: 500 }, delta("after"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const reader = (await bridge.model(fixture.profile, "gpt-test").doStream(call("u1", "use tools"))).stream.getReader()
    const first: LanguageModelV3StreamPart[] = []
    for (;;) {
      const { done: end, value } = await reader.read()
      if (end) break
      first.push(value)
      // What OpenCode does on a tool call: it runs the tool at once, while the step streams on.
      if (value.type === "tool-call" && value.toolCallId === "tool-1") await writeFile(done, "")
    }
    expect(first.filter((part) => part.type === "tool-call" || part.type === "tool-result").map((part: any) => [part.type, part.toolCallId]))
      .toEqual([["tool-call", "cmd-1"], ["tool-call", "tool-1"], ["tool-result", "cmd-1"]])
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    // OpenCode's next request carries the tool's result, which Codex gets.
    await drain((await bridge.model(fixture.profile, "gpt-test").doStream(resume(call("u1", "use tools"), "tool-1", "relayed output"))).stream)
    expect((await fixture.log()).filter((message) => message.result?.contentItems).map((message) => message.result))
      .toEqual([{ success: true, contentItems: [{ type: "inputText", text: "relayed output" }] }])
  } finally {
    await rm(done, { force: true })
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a step whose native tool never reports its end still ends after a bound, and its OpenCode result reaches Codex", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "hangs", commandActions: [], cwd: "." }
  const fixture = await serverFixture({ turns: [[
    { notify: { method: "item/started", params: { threadId: "$THREAD", turnId: "$TURN", item: command } } },
    request("execute", "tool-1"),
    // Its end comes only after the bound: a result in a later step would have no call there.
    { notify: { method: "item/completed", params: { threadId: "$THREAD", turnId: "$TURN", item: { ...command, status: "completed", exitCode: 0, aggregatedOutput: "" } } } },
    delta("after"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    // Production ratios: the step gives up on the native tool well before the OpenCode tool times out.
    toolTimeoutMs: 1_000,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tools")
    const first = await drain((await model.doStream(initial)).stream)
    // The native call gets a failed result in the same step: never a call without its result.
    expect(first.filter((part) => part.type === "tool-call" || part.type === "tool-result").map((part: any) => [part.type, part.toolCallId, part.isError]))
      .toEqual([["tool-call", "cmd-1", undefined], ["tool-call", "tool-1", undefined], ["tool-result", "cmd-1", true]])
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    const rest = await drain((await model.doStream(resume(initial, "tool-1", "relayed output"))).stream)
    expect(rest.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["after"])
    expect(rest.some((part) => part.type === "tool-result")).toBe(false)
    expect((await fixture.log()).filter((message) => message.result?.contentItems).map((message) => message.result))
      .toEqual([{ success: true, contentItems: [{ type: "inputText", text: "relayed output" }] }])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a continuation cancelled while it reads the session for lost results still ends its run", async () => {
  const fixture = await serverFixture({ turns: [
    [request("execute", "tool-1", true), { waitInterrupt: true }, { complete: "interrupted" }],
    [delta("next"), { complete: "completed" }],
  ] })
  let release = () => {}
  const held = new Promise<unknown[]>((resolve) => { release = () => resolve([]) })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    history: () => held,
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tool")
    await drain((await model.doStream(initial)).stream)
    // The result is missing from this request: the continuation reads the session for it.
    const reader = (await model.doStream({ ...initial, headers: { ...initial.headers } })).stream.getReader()
    expect((await reader.read()).value?.type).toBe("stream-start")
    await reader.cancel()
    release()
    const next = await drain((await model.doStream(call("u2", "go on"))).stream)
    expect(next.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["next"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Stop frees a run whose continuation waits on a session read that never ends", async () => {
  const fixture = await serverFixture({ turns: [
    [request("execute", "tool-1", true), { waitInterrupt: true }, { complete: "interrupted" }],
    [delta("next"), { complete: "completed" }],
  ] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    history: () => new Promise(() => {}),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tool")
    await drain((await model.doStream(initial)).stream)
    const reader = (await model.doStream({ ...initial, headers: { ...initial.headers } })).stream.getReader()
    expect((await reader.read()).value?.type).toBe("stream-start")
    const started = Date.now()
    await reader.cancel()
    const next = await drain((await model.doStream(call("u2", "go on"))).stream)
    expect(next.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["next"])
    expect(Date.now() - started).toBeLessThan(2_000)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a long approval leaves the native tool's fallback no wait, so the OpenCode result still beats its timeout", async () => {
  const command = { type: "commandExecution", id: "cmd-1", command: "hangs", commandActions: [], cwd: "." }
  const fixture = await serverFixture({ turns: [[
    { notify: { method: "item/started", params: { threadId: "$THREAD", turnId: "$TURN", item: command } } },
    request("execute", "tool-1"), delta("after"), { complete: "completed" },
  ]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "ask" as const }),
    // Production ratio: the approval takes most of the tool timeout; the usage wait is the default.
    toolTimeoutMs: 1_000,
    assertPermission: () => new Promise((resolve) => setTimeout(resolve, 800)),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tools")
    const first = await drain((await model.doStream(initial)).stream)
    expect(first.filter((part) => part.type === "tool-call" || part.type === "tool-result").map((part: any) => [part.type, part.toolCallId, part.isError]))
      .toEqual([["tool-call", "cmd-1", undefined], ["tool-call", "tool-1", undefined], ["tool-result", "cmd-1", true]])
    await drain((await model.doStream(resume(initial, "tool-1", "relayed output"))).stream)
    expect((await fixture.log()).filter((message) => message.result?.contentItems).map((message) => message.result))
      .toEqual([{ success: true, contentItems: [{ type: "inputText", text: "relayed output" }] }])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a session read for lost results that never ends times out, and Codex gets the result as lost", async () => {
  const fixture = await serverFixture({ turns: [[request("execute", "tool-1"), delta("after"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    historyReadMs: 300, history: () => new Promise(() => {}),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tool")
    await drain((await model.doStream(initial)).stream)
    // The result is missing from this request, and no Stop comes.
    const rest = await drain((await model.doStream({ ...initial, headers: { ...initial.headers } })).stream)
    expect(rest.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["after"])
    expect((await fixture.log()).filter((message) => message.result?.contentItems).map((message) => message.result))
      .toEqual([{ success: false, contentItems: [{ type: "inputText", text: TOOL_RESULT_LOST }] }])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a turn that ends while a continuation reads the session for lost results still starts its message", async () => {
  const fixture = await serverFixture({ turns: [
    [request("execute", "tool-1", true), { sleep: 300 }, { complete: "completed" }],
    [delta("follow-up"), { complete: "completed" }],
  ] })
  // The session read (for a result the prompt lacks) outlasts the turn.
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    history: async () => { await new Promise((resolve) => setTimeout(resolve, 600)); return [] },
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tool")
    await drain((await model.doStream(initial)).stream)
    const next: LanguageModelV3CallOptions = {
      ...initial,
      headers: { ...initial.headers, "x-opencode-user-message-id": "u2" },
      prompt: [...initial.prompt, { role: "user", content: [{ type: "text", text: "and then this" }], providerOptions: { codexMultiuser: { messageId: "u2" } } }],
    }
    const rest = await drain((await model.doStream(next)).stream)
    expect(rest.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["follow-up"])
    const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
    expect(turns.map((message) => message.params.clientUserMessageId)).toEqual(["u1", "u2"])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a message delivered after a compaction dropped the tool results still reaches Codex", async () => {
  const fixture = await serverFixture({ turns: [[request(), delta("continued"), { complete: "completed" }]] })
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
  })
  try {
    const model = bridge.model(fixture.profile, "gpt-test")
    const initial = call("u1", "use tool")
    await drain((await model.doStream(initial)).stream)
    const next: LanguageModelV3CallOptions = {
      ...initial,
      headers: { ...initial.headers, "x-opencode-user-message-id": "u2" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "<conversation-checkpoint>The following is a summary and serialized record of earlier conversation.<summary>s</summary></conversation-checkpoint>" }] },
        { role: "user", content: [{ type: "text", text: "and then this" }], providerOptions: { codexMultiuser: { messageId: "u2" } } },
      ],
    }
    await drain((await model.doStream(next)).stream)
    const steers = (await fixture.log()).filter((message) => message.method === "turn/steer").map((message) => message.params)
    expect(steers.map((params) => [params.clientUserMessageId, params.input.map((part: any) => part.text)])).toEqual([["u2", ["and then this"]]])
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

describe("a tool result for a turn that has ended", () => {
  const markedResume = (
    initial: LanguageModelV3CallOptions,
    profileId: string,
    id: string,
    text = "tool output",
    after: LanguageModelV3CallOptions["prompt"] = [],
  ): LanguageModelV3CallOptions => ({
    ...initial,
    prompt: [
      ...initial.prompt,
      {
        role: "assistant",
        content: [{
          type: "tool-call", toolCallId: id, toolName: "execute", input: {},
          providerOptions: { [profileId]: { codexMultiuser: true } },
        }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: id, toolName: "execute", output: { type: "text", value: text } }],
      },
      ...after,
    ],
  })

  test("after an interrupt, the late result ends locally and Codex doesn't get the old message again", async () => {
    const fixture = await serverFixture({ turns: [
      [request(), { complete: "interrupted" }],
      [delta("should not run"), { complete: "completed" }],
    ] })
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      const initial = call("u1", "Run a tool")
      const first = await drain((await model.doStream(initial)).stream)
      expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

      bridge.interruptSession("chat")
      await new Promise((resolve) => setTimeout(resolve, 50))
      const late = await drain((await model.doStream(markedResume(initial, fixture.profile.id, "tool-1", "late output"))).stream)
      const deltas = late.filter((part) => part.type === "text-delta") as Array<{ delta: string; providerMetadata?: Record<string, any> }>
      expect(deltas.map((part) => part.delta).join("")).toBe(
        "Codex's turn ended while OpenCode was running its tool, so the result wasn't passed on. Send a message to continue.",
      )
      expect(deltas[0]?.providerMetadata?.[fixture.profile.id]).toMatchObject({ codexLocal: true, codexMultiuser: true })
      expect(late.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "dead_turn_continuation" } })
      const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
      expect(turns).toHaveLength(1)
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a user message after the late result still reaches Codex", async () => {
    const fixture = await serverFixture({ turns: [
      [request(), { complete: "interrupted" }],
      [delta("retried"), { complete: "completed" }],
    ] })
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      const initial = call("u1", "Run a tool")
      await drain((await model.doStream(initial)).stream)

      bridge.interruptSession("chat")
      const next: LanguageModelV3CallOptions = {
        ...markedResume(initial, fixture.profile.id, "tool-1", "late output", [
          { role: "user", content: [{ type: "text", text: "try again" }], providerOptions: { codexMultiuser: { messageId: "u2" } } },
        ]),
        headers: { ...initial.headers, "x-opencode-user-message-id": "u2" },
      }
      const reply = await drain((await model.doStream(next)).stream)
      expect(reply.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["retried"])
      const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
      expect(turns.map((message) => message.params.clientUserMessageId)).toEqual(["u1", "u2"])
      expect(turns[1]?.params.input.map((part: any) => part.text)).toEqual(["try again"])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })

  test("a turn still waiting for the result gets it as before", async () => {
    const fixture = await serverFixture({ turns: [[request(), delta("done"), { complete: "completed" }]] })
    const bridge = new CodexBridge(fixture.manager, {
      cwd: fixture.dir, paths: { homeDir: fixture.dir }, selection: (_, model) => ({ model, fast: false, codeMode: true, mode: "auto" as const }),
    })
    try {
      const model = bridge.model(fixture.profile, "gpt-test")
      const initial = call("u1", "Run a tool")
      await drain((await model.doStream(initial)).stream)
      const second = await drain((await model.doStream(markedResume(initial, fixture.profile.id, "tool-1", "loaded"))).stream)
      expect(second.filter((part) => part.type === "text-delta").map((part: any) => part.delta)).toEqual(["done"])
      const log = await fixture.log()
      expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
      expect(log.filter((message) => message.result?.contentItems).map((message) => message.result)).toEqual([
        { success: true, contentItems: [{ type: "inputText", text: "loaded" }] },
      ])
    } finally {
      await bridge.dispose()
      await fixture.dispose()
    }
  })
})
