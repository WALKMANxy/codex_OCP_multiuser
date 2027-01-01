import { describe, expect, spyOn, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { CodexBridge } from "../src/codex-bridge.js"
import { restoreMessageIds, WAKE_TEXT } from "../src/handoff.js"
import { setupCodex } from "../src/index.js"
import { serverFixture } from "./server-fixture.js"

test("plugin wires providers, Fast settings, local hooks and default approval precedence", async () => {
  const fixture = await serverFixture({ models: [{
    id: "gpt-test", model: "gpt-test", displayName: "Test", hidden: false, isDefault: true,
    defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }],
    serviceTiers: [{ id: "priority", name: "Fast" }],
  }] })
  const registrations = new Map<string, any>()
  const register = (key: string, value: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
  }
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    tool: { transform: (fn: any) => register("tool", fn), hook: register },
    aisdk: { hook: register },
    session: {
      hook: register,
      get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }),
      list: async (query: any) => ({
        data: query.parentID === "chat" ? [{ id: "ses_child", title: "Review BMW", agent: "general", time: { created: Date.now() - 5000, busy: Date.now() - 5000 } }] : [],
        cursor: {},
      }),
    },
    rpc: { register: (_: any, methods: any) => register("rpc", methods) },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const provid: any[] = []
    registrations.get("provider")({ get: () => undefined, add: (value: any) => provid.push(value) })
    expect(provid[0].info.id).toBe("codex-default")
    const rules = [{ action: "*", resource: "*", effect: "allow" }, { action: "codex.edit", resource: "*.env", effect: "deny" }]
    registrations.get("agent")({
      list: () => [{ id: "build" }],
      update: (_: string, change: (draft: any) => void) => change({ permissions: rules }),
    })
    expect(rules.map((rule) => rule.effect)).toEqual(["allow", "ask", "ask", "deny"])
    // Messaging an unlinked session asks too (session_send).
    expect(rules.map((rule) => rule.action)).toEqual(["*", "session_link.message", "codex.*", "codex.edit"])
    // The subagents tool: the calling chat's children; one another plugin registered first is kept.
    const tools = new Map<string, any>()
    registrations.get("tool")({ get: (id: string) => tools.get(id), add: (tool: any) => tools.set(tool.name, tool) })
    expect((await tools.get("subagents").execute({}, { sessionID: "chat" })).content).toContain("[running] Review BMW")
    const theirs = { name: "subagents" }
    tools.set("subagents", theirs)
    registrations.get("tool")({ get: (id: string) => tools.get(id), add: (tool: any) => tools.set(tool.name, tool) })
    expect(tools.get("subagents")).toBe(theirs)

    // A tool's answer is kept when it ends: a compaction can hide it from the next request.
    const kept = spyOn(CodexBridge.prototype, "captureToolResults")
    registrations.get("execute.after")({ tool: "question", sessionID: "chat", id: "call-1", status: "completed", result: { output: "yes" } })
    expect(kept.mock.calls).toEqual([["chat", [{ content: [{ type: "tool", id: "call-1", state: { status: "completed", content: [{ type: "text", text: "yes" }] } }] }]]])
    kept.mockRestore()

    const profileId = fixture.profile.id
    const sessionID = "chat"
    const rpc = registrations.get("rpc")
    expect(await rpc.chatState({ profileId, sessionID })).toEqual({ fast: false, mode: "auto", codeMode: true })
    await rpc.setFast({ profileId, sessionID, fast: true })
    expect(await rpc.chatState({ profileId, sessionID })).toEqual({ fast: true, mode: "auto", codeMode: true })
    await expect(rpc.logout({ profileId })).rejects.toThrow("Confirm")
    expect(await rpc.refreshModels({})).toEqual({ profiles: [{ profileId, name: expect.any(String), updated: true, modelCount: 1 }] })
    const messages = [{ role: "user", id: "message", content: [{ type: "text", text: "Write a short title" }] }]
    const title = { model: { providerID: profileId }, messages }
    registrations.get("title")(title)
    expect(title).toMatchObject({ result: "Write a short title" })
    // OpenCode's own title request wraps the first message in its instructions.
    const wrapped = { model: { providerID: profileId }, messages: [{ role: "user", content: [{ type: "text", text: "Here is the first message of the conversation:\n\n<message>\nRename the build step\n</message>\n\nReply with only the title." }] }] }
    registrations.get("title")(wrapped)
    expect(wrapped).toMatchObject({ result: "Rename the build step" })
    const contextInput = {
      model: { providerID: profileId }, sessionID,
      messages: [{ role: "user", id: "earlier", content: [{ type: "text", text: "Earlier" }] }, { role: "assistant", content: [] }, ...messages],
    }
    registrations.get("context")(contextInput)
    // Every user message carries its ID, not just the latest.
    expect(restoreMessageIds(contextInput.messages).map((message: any) => message.providerOptions?.codexMultiuser?.messageId)).toEqual(["earlier", undefined, "message"])
    const headers = {}
    registrations.get("model.request")({ model: { providerID: profileId, variant: "ultra" }, sessionID, agent: "build", kind: "primary", headers })
    const binding = { model: { package: provid[0].info.package, providerID: profileId, modelID: "gpt-test" } }
    registrations.get("language")(binding)
    const { stream } = await (binding as any).language.doStream({ prompt: messages, headers })
    for await (const part of stream) expect(part.type).not.toBe("error")
    const log = await fixture.log()
    expect(log.find((message) => message.method === "thread/start")?.params).toMatchObject({
      serviceTier: "priority", config: { model_reasoning_effort: "ultra" }, approvalsReviewer: "user",
    })
    expect(log.find((message) => message.method === "turn/start")?.params.clientUserMessageId).toBe("message")
    expect(log.filter((message) => message.method === "turn/start")).toHaveLength(1)
  } finally {
    await dispose?.()
    await fixture.dispose()
  }
  expect(registrations.size).toBe(0)
})

test("a finished sign-in never reports over a newer one", async () => {
  const fixture = await serverFixture({ handlers: { "account/login/start": { result: { type: "apiKey" } } } })
  const registrations = new Map<string, any>()
  const events: { name: string; data: any }[] = []
  let onUsage: (() => void) | undefined
  const register = (key: string, value: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
  }
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    tool: { transform: (fn: any) => register("tool", fn) },
    aisdk: { hook: register },
    session: {
      hook: register,
      get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }),
      list: async (query: any) => ({
        data: query.parentID === "chat" ? [{ id: "ses_child", title: "Review BMW", agent: "general", time: { created: Date.now() - 5000, busy: Date.now() - 5000 } }] : [],
        cursor: {},
      }),
    },
    rpc: {
      register: async (_: any, methods: any) => ({
        ...(await register("rpc", methods)),
        events: { emit: (name: string, data: unknown) => { events.push({ name, data }); if (name === "usageChanged") onUsage?.() } },
      }),
    },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const rpc = registrations.get("rpc")
    const profileId = fixture.profile.id
    let second: Promise<unknown> | undefined
    let secondAt = -1
    // The first sign-in succeeds (refreshAfterAuth announces usage); retry a new sign-in on every
    // microtask until the first job is gone, which lands before the first job's done handler.
    onUsage = () => {
      onUsage = undefined
      let tries = 0
      const attempt = () => {
        const pending = rpc.startLogin({ profileId, method: "chatgpt" })
        pending.catch(() => {})
        if (!/in progress/.test(String(Bun.peek(pending)))) {
          second = pending
          secondAt = events.length
        } else if (++tries < 10_000) queueMicrotask(attempt)
      }
      queueMicrotask(attempt)
    }
    expect(await rpc.startLogin({ profileId, method: "apiKey", apiKey: "sk-test" })).toMatchObject({ phase: "succeeded" })
    while (!second) await new Promise((resolve) => setTimeout(resolve, 5))
    await second.catch(() => {})
    const start = Date.now()
    while (!events.slice(secondAt).some((event) => event.name === "loginChanged" && event.data.phase === "failed") && Date.now() - start < 3_000) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const after = events.slice(secondAt).filter((event) => event.name === "loginChanged").map((event) => event.data.phase)
    expect(after).toEqual(["failed"])
    expect(await rpc.loginState({ profileId })).toMatchObject({ phase: "failed" })
  } finally {
    await dispose?.()
    await fixture.dispose()
  }
})

test("signing out drops the account's rate limits and announces the empty snapshot", async () => {
  const limits = { limitId: "codex", primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: null }
  const fixture = await serverFixture({ handlers: { "account/rateLimits/read": { result: { rateLimits: limits } } } })
  const registrations = new Map<string, any>()
  const events: { name: string; data: any }[] = []
  const register = (key: string, value: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
  }
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    tool: { transform: (fn: any) => register("tool", fn) },
    aisdk: { hook: register },
    session: {
      hook: register,
      get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }),
      list: async (query: any) => ({
        data: query.parentID === "chat" ? [{ id: "ses_child", title: "Review BMW", agent: "general", time: { created: Date.now() - 5000, busy: Date.now() - 5000 } }] : [],
        cursor: {},
      }),
    },
    rpc: {
      register: async (_: any, methods: any) => ({
        ...(await register("rpc", methods)), events: { emit: (name: string, data: unknown) => { events.push({ name, data }) } },
      }),
    },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const rpc = registrations.get("rpc")
    const profileId = fixture.profile.id
    expect((await rpc.getUsage({ profileId })).primary?.usedPercent).toBe(40)
    events.length = 0
    await rpc.logout({ profileId, confirmDefault: true })
    const usageEvents = events.filter((event) => event.name === "usageChanged")
    expect(usageEvents.length).toBeGreaterThan(0)
    expect(usageEvents.at(-1)?.data).toMatchObject({ profileId, primary: null, fetchedAt: 0 })
  } finally {
    await dispose?.()
    await fixture.dispose()
  }
})

test("Codex compacts its thread once OpenCode applies the plugin's checkpoint, not when the summary is prepared", async () => {
  const fixture = await serverFixture({ turns: [[{ complete: "completed" }], [{ complete: "completed" }], [{ complete: "completed" }]] })
  const registrations = new Map<string, any>()
  const register = (key: string, value: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
  }
  let history: unknown[] = []
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }), context: async () => history },
    rpc: { register: (_: any, methods: any) => register("rpc", methods) },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const profileId = fixture.profile.id
    const binding = { model: { package: "aisdk:codex-multiuser", providerID: profileId, modelID: "gpt-test" } }
    registrations.get("language")(binding)
    const tagged = (id: string, text: string) => ({ role: "user", content: [{ type: "text", text }], providerOptions: { codexMultiuser: { messageId: id } } })
    const send = async (id: string, prompt: unknown[]) => {
      const { stream } = await (binding as any).language.doStream({
        prompt, headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id, "x-opencode-request-kind": "primary" },
      })
      for await (const _ of stream) {}
    }
    const methods = async () => (await fixture.log()).map((message) => message.method).filter((method) => method === "thread/compact/start" || method === "turn/start")
    history = [{ type: "user", id: "u1", text: "hello" }]
    await send("u1", [tagged("u1", "hello")])
    history.push({ type: "assistant", id: "a1", model: { providerID: profileId }, content: [{ type: "text", text: "hi there" }] })

    // OpenCode prepares the summary ahead of time (and may never use it): nothing reaches Codex.
    const input: any = { model: { providerID: profileId }, sessionID: "chat", messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }
    await registrations.get("compaction")(input)
    expect(input.result.summary).toContain("hello")
    expect(await methods()).toEqual(["turn/start"])

    // The checkpoint applied: the next turn starts from it, and Codex compacts first, once.
    const summary = input.result.summary
    history = [{ id: "c1", type: "compaction", status: "completed", summary, metadata: input.result.metadata }, { type: "user", id: "u2", text: "next" }]
    const checkpoint = { role: "user", content: [{ type: "text", text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n<summary>${summary}</summary>\n</conversation-checkpoint>` }] }
    await send("u2", [checkpoint, tagged("u2", "next")])
    expect(await methods()).toEqual(["turn/start", "thread/compact/start", "turn/start"])
    history.push({ type: "assistant", id: "a2", model: { providerID: profileId }, content: [{ type: "text", text: "ok" }] }, { type: "user", id: "u3", text: "again" })
    await send("u3", [checkpoint, { role: "assistant", content: [{ type: "text", text: "ok" }] }, tagged("u3", "again")])
    expect(await methods()).toEqual(["turn/start", "thread/compact/start", "turn/start", "turn/start"])
  } finally {
    await dispose?.()
    await fixture.dispose()
  }
})

test("OpenCode's real compaction: the new message folded into the checkpoint goes to Codex as the turn's input", async () => {
  const fixture = await serverFixture({ turns: [[{ complete: "completed" }], [{ complete: "completed" }]] })
  const registrations = new Map<string, any>()
  const register = (key: string, value: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
  }
  let history: unknown[] = []
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }), context: async () => history },
    rpc: { register: (_: any, methods: any) => register("rpc", methods) },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const profileId = fixture.profile.id
    const binding = { model: { package: "aisdk:codex-multiuser", providerID: profileId, modelID: "gpt-test" } }
    registrations.get("language")(binding)
    const send = async (id: string, prompt: unknown[]) => {
      const { stream } = await (binding as any).language.doStream({
        prompt, headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id, "x-opencode-request-kind": "primary" },
      })
      for await (const _ of stream) {}
    }
    const contextHook = async (messages: any[]) => {
      const input: any = { model: { providerID: profileId }, sessionID: "chat", tools: {}, system: [], messages }
      await registrations.get("context")(input)
      // The request: the context hook's messages, tagged as the AI SDK passes them on.
      return input.messages.map(({ id: _id, metadata: _metadata, providerMetadata, ...message }: any) => ({ ...message, ...(providerMetadata ? { providerOptions: providerMetadata } : {}) }))
    }
    history = [{ type: "user", id: "u1", text: "remember OTTER" }]
    await send("u1", await contextHook([{ id: "u1", role: "user", content: [{ type: "text", text: "remember OTTER" }] }]))
    history.push({ type: "assistant", id: "a1", model: { providerID: profileId }, content: [{ type: "text", text: "ready" }] })

    // The hook gets the new message too; the request after it has only the checkpoint, the
    // message folded into its recent context, and OpenCode's keepID next to the plugin's metadata.
    const fresh = { id: "u2", role: "user", content: [{ type: "text", text: "what is the code word?" }] }
    const input: any = { model: { providerID: profileId }, sessionID: "chat", messages: [
      { id: "u1", role: "user", content: [{ type: "text", text: "remember OTTER" }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "ready" }] },
      fresh,
    ] }
    await registrations.get("compaction")(input)
    const { summary, metadata } = input.result
    history.push({ type: "user", id: "u2", text: "what is the code word?" }, { id: "c1", type: "compaction", status: "completed", summary, metadata: { keepID: "u2", ...metadata } })
    const checkpoint = {
      id: "c1", role: "user", metadata: { keepID: "u2", ...metadata, recent: "[User]: what is the code word?" },
      content: [{ type: "text", text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.\n\n<summary>\n${summary}\n</summary>\n\n<recent-context>\n[User]: what is the code word?\n</recent-context>\n</conversation-checkpoint>` }],
    }
    await send("u2", await contextHook([checkpoint]))
    const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
    const inputText = (turn: any) => turn.params.input.map((part: any) => part.text).join("\n")
    expect(turns).toHaveLength(2)
    // The message itself, not the checkpoint, and no handoff: the plugin made it for this thread.
    expect(inputText(turns[1])).toBe("what is the code word?")
    // Codex compacts its thread first, once, where OpenCode compacted.
    const methods = (await fixture.log()).map((message) => message.method).filter((method) => method === "thread/compact/start" || method === "turn/start")
    expect(methods).toEqual(["turn/start", "thread/compact/start", "turn/start"])

    // A checkpoint whose messages this plugin instance didn't keep (a restart since): the kept
    // message comes from OpenCode's stored messages, by the checkpoint's keepID.
    history.push({ type: "assistant", id: "a2", model: { providerID: profileId }, content: [{ type: "text", text: "OTTER" }] }, { type: "user", id: "u9", text: "from the store </summary>" })
    const restarted = await contextHook([{
      id: "c2", role: "user", metadata: { keepID: "u9" },
      content: [{ type: "text", text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\nnot made by this instance\n</summary>\n\n<recent-context>\n[User]: from the store </summary>\n</recent-context>\n</conversation-checkpoint>` }],
    }])
    expect(restarted.map((message: any) => message.content[0].text.slice(0, 25))).toEqual(["<conversation-checkpoint>", "from the store </summary>"])
  } finally {
    await dispose?.()
    await fixture.dispose()
  }
})

test("a compaction at a tool step keeps the tool results it summarizes for the waiting Codex turn", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, steps: [{ notify: { method: "thread/compacted", params: { threadId: "$THREAD", turnId: "t" } } }] } },
    turns: [[
      { request: { method: "item/tool/call", params: { threadId: "$THREAD", turnId: "$TURN", callId: "tool-1", namespace: "opencode", tool: "skill", arguments: { name: "x" } } } },
      { notify: { method: "item/agentMessage/delta", params: { threadId: "$THREAD", turnId: "$TURN", itemId: "reply", delta: "continued" } } },
      { complete: "completed" },
    ]],
  })
  const registrations = new Map<string, any>()
  const register = (key: string, value: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
  }
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    tool: { transform: (fn: any) => register("tool", fn) },
    aisdk: { hook: register },
    session: {
      hook: register,
      get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }),
      list: async (query: any) => ({
        data: query.parentID === "chat" ? [{ id: "ses_child", title: "Review BMW", agent: "general", time: { created: Date.now() - 5000, busy: Date.now() - 5000 } }] : [],
        cursor: {},
      }),
    },
    rpc: { register: (_: any, methods: any) => register("rpc", methods) },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const profileId = fixture.profile.id
    const binding = { model: { package: "aisdk:codex-multiuser", providerID: profileId, modelID: "gpt-test" } }
    registrations.get("language")(binding)
    const headers = { "x-opencode-session-id": "chat", "x-opencode-user-message-id": "u1", "x-opencode-request-kind": "primary" }
    const tools = [{ type: "function", name: "skill", inputSchema: { type: "object" } }]
    const first: any[] = []
    for await (const part of (await (binding as any).language.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "use tool" }] }], headers, tools,
    })).stream) first.push(part)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

    // OpenCode compacts at the tool step boundary: the hook's transcript still has the result. It
    // compacts with another provider's model (agents.compaction.model), and another hook already
    // answered: the result is kept all the same.
    const input: any = {
      model: { providerID: "another-provider" }, sessionID: "chat", result: { summary: "from another hook" },
      messages: [
        { role: "user", content: [{ type: "text", text: "use tool" }] },
        { role: "assistant", content: [{ type: "tool-call", id: "tool-1", name: "skill", input: { name: "x" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "tool-1", name: "skill", result: { type: "text", value: "skill body" } }] },
      ],
    }
    await registrations.get("compaction")(input)
    expect(input.result).toEqual({ summary: "from another hook" })

    // The next request has only the checkpoint.
    const rest: any[] = []
    for await (const part of (await (binding as any).language.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "<conversation-checkpoint>summary</conversation-checkpoint>" }] }], headers, tools,
    })).stream) rest.push(part)
    expect(rest.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["continued"])
    const log = await fixture.log()
    expect(log.filter((message) => message.result?.contentItems).map((message) => message.result)).toEqual([
      { success: true, contentItems: [{ type: "inputText", text: "skill body" }] },
    ])
    // A continuation was waiting: Codex's compaction would have interrupted the turn.
    expect(log.some((message) => message.method === "thread/compact/start")).toBe(false)
  } finally {
    await dispose?.()
    await fixture.dispose()
  }
})

test("a throwing event handler is logged and does not stop later events like session.deleted", async () => {
  const fixture = await serverFixture({ models: [{
    id: "gpt-test", model: "gpt-test", displayName: "Test", hidden: false, isDefault: true,
    defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }],
  }] })
  const register = () => Promise.resolve({ dispose: async () => {} })
  const deleted: Array<[string, string]> = []
  const warnings: unknown[][] = []
  const interrupt = spyOn(CodexBridge.prototype, "interruptSession").mockImplementation(() => {
    throw new Error("boom sk-12345678901234567890")
  })
  const del = spyOn(CodexBridge.prototype, "deleteSession").mockImplementation(async (profileId: string, sessionId: string) => {
    deleted.push([profileId, sessionId])
  })
  const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warnings.push(args)
  })
  const events = [
    { type: "session.execution.interrupted", data: { sessionID: "ses-bad" } },
    { type: "session.deleted", data: { sessionID: "ses-gone" } },
  ]
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: register, reload: async () => {} },
    agent: { transform: register },
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }) },
    rpc: { register },
    event: {
      async *subscribe() {
        for (const event of events) yield event
      },
    },
  }
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const deadline = Date.now() + 2_000
    while (deleted.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(deleted).toEqual([[fixture.profile.id, "ses-gone"]])
    expect(warnings).toHaveLength(1)
    const payload = warnings[0]?.[1] as { eventType?: string; error?: string } | undefined
    expect(payload?.eventType).toBe("session.execution.interrupted")
    expect(payload?.error).toContain("boom")
    expect(payload?.error).not.toContain("sk-12345678901234567890")
  } finally {
    interrupt.mockRestore()
    del.mockRestore()
    warn.mockRestore()
    await dispose?.()
    await fixture.dispose()
  }
})

describe("a compaction that kept a stretch of recent messages (keepID before the new message)", () => {
  // As in a real chat: Codex answered u1, u_old and u_mid; the summary request ended with u_old,
  // whose answer is in the kept stretch with u_mid's exchange and the new message u_new.
  const run = async (midAnsweredByCodex: boolean) => {
    const fixture = await serverFixture({ turns: [[{ complete: "completed" }], [{ complete: "completed" }], [{ complete: "completed" }]] })
    const registrations = new Map<string, any>()
    const register = (key: string, value: any) => {
      registrations.set(key, value)
      return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
    }
    const context = {
      location: { directory: fixture.dir },
      options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
      provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
      agent: { transform: (fn: any) => register("agent", fn) },
      aisdk: { hook: register },
      session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }), context: async () => [] },
      rpc: { register: (_: any, methods: any) => register("rpc", methods) },
      event: { async *subscribe() {} },
    }
    await mkdir(fixture.profile.codexHome)
    let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
    try {
      dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
      const profileId = fixture.profile.id
      const binding = { model: { package: "aisdk:codex-multiuser", providerID: profileId, modelID: "gpt-test" } }
      registrations.get("language")(binding)
      const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] })
      const reply = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }] })
      const turn = async (messages: any[], input: any = { model: { providerID: profileId }, sessionID: "chat", tools: {}, system: [], messages }) => {
        await registrations.get("context")(input)
        const id = input.messages.at(-1).id
        const { stream } = await (binding as any).language.doStream({
          prompt: input.messages.map(({ id: _id, metadata: _metadata, providerMetadata, ...message }: any) => ({ ...message, ...(providerMetadata ? { providerOptions: providerMetadata } : {}) })),
          headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id, "x-opencode-request-kind": "primary" },
        })
        for await (const _ of stream) {}
      }
      const prompt = (id: string, text: string) => registrations.get("prompt")({ sessionID: "chat", messageID: id, prompt: { text }, delivery: "queue" })
      await prompt("u1", "set up phase 2")
      await turn([user("u1", "set up phase 2")])
      await prompt("u_old", "remove the phrase")
      await turn([user("u1", "set up phase 2"), reply("a1", "done"), user("u_old", "remove the phrase")])
      await prompt("u_mid", "next phase?")
      // Another model's turn never reaches Codex.
      if (midAnsweredByCodex) await turn([user("u1", "set up phase 2"), reply("a1", "done"), user("u_old", "remove the phrase"), reply("a_old", "removed"), user("u_mid", "next phase?")])
      await prompt("u_new", "about channels")
      const compaction: any = { model: { providerID: profileId }, sessionID: "chat", messages: [user("u1", "set up phase 2"), reply("a1", "done"), user("u_old", "remove the phrase")] }
      await registrations.get("compaction")(compaction)
      const { summary, metadata } = compaction.result
      const recent = "[Assistant]: removed\n[User]: next phase?\n[Assistant]: phase 3 ready\n[User]: about channels"
      const checkpoint = {
        id: "c1", role: "user", metadata: { keepID: "a_old", recent, ...metadata },
        content: [{ type: "text", text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\n${summary}\n</summary>\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>` }],
      }
      const input: any = { model: { providerID: profileId }, sessionID: "chat", tools: {}, system: [], messages: [checkpoint] }
      const before = (await fixture.log()).length
      await turn([checkpoint], input)
      const started = (await fixture.log()).slice(before).filter((message) => message.method === "turn/start")
      return { messages: input.messages, inputs: started.map((message: any) => message.params.input.map((part: any) => part.text)) }
    } finally {
      await dispose?.()
      await fixture.dispose()
    }
  }

  test("the new message goes back after the checkpoint, not the old one already answered", async () => {
    const { messages, inputs } = await run(true)
    expect(inputs.map((input) => input.at(-1))).toEqual(["about channels"])
    expect(messages.map((message: any) => message.id)).toEqual(["c1", "u_new"])
    expect(messages[1].content[0].text).toBe("about channels")
  })

  test("another model answered in the kept stretch: Codex gets the new message behind the history, never the old one", async () => {
    const { messages, inputs } = await run(false)
    expect(messages.map((message: any) => message.id)).toEqual(["c1", "u_new"])
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toHaveLength(2)
    expect(inputs[0][0]).toContain("[Assistant]: phase 3 ready")
    expect(inputs[0][1]).toBe("about channels")
  })
})

describe("a compaction OpenCode ran for a message that isn't the user's", () => {
  const RESULT = "<background-result>\nRESULT-ALPHA\n\n[User]s aside, done\n</background-result>"
  /** A chat whose first turn is done, then a checkpoint with `recent`; `queued` came through the inbox. */
  const run = async (recent: string, queued: Record<string, string>, repeat = false) => {
    const fixture = await serverFixture({ turns: [[{ complete: "completed" }], [{ complete: "completed" }], [{ complete: "completed" }]] })
    const registrations = new Map<string, any>()
    const register = (key: string, value: any) => {
      registrations.set(key, value)
      return Promise.resolve({ dispose: async () => { registrations.delete(key) } })
    }
    const seen = Promise.withResolvers<void>()
    const context = {
      location: { directory: fixture.dir },
      options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
      provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
      agent: { transform: (fn: any) => register("agent", fn) },
      aisdk: { hook: register },
      // As OpenCode answers it after a compaction: nothing from behind the checkpoint.
      session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }), context: async () => [] },
      rpc: { register: (_: any, methods: any) => register("rpc", methods) },
      event: {
        async *subscribe() {
          for (const [id, text] of Object.entries(queued)) {
            yield { type: "session.inbox.enqueued", location: { directory: fixture.dir }, data: { sessionID: "chat", inboxID: id, item: { type: "synthetic", delivery: "queue", payload: { text } } } }
          }
          seen.resolve()
        },
      },
    }
    await mkdir(fixture.profile.codexHome)
    let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
    try {
      dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
      await seen.promise
      const profileId = fixture.profile.id
      const binding = { model: { package: "aisdk:codex-multiuser", providerID: profileId, modelID: "gpt-test" } }
      registrations.get("language")(binding)
      const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] })
      const turn = async (messages: any[]) => {
        const input: any = { model: { providerID: profileId }, sessionID: "chat", tools: {}, system: [], messages }
        await registrations.get("context")(input)
        const headers: any = {}
        await registrations.get("model.request")({ model: { providerID: profileId }, sessionID: "chat", kind: "primary", agent: "build", headers })
        const { stream } = await (binding as any).language.doStream({
          prompt: input.messages.map(({ id: _id, metadata: _metadata, providerMetadata, ...message }: any) => ({ ...message, ...(providerMetadata ? { providerOptions: providerMetadata } : {}) })),
          headers,
        })
        for await (const _ of stream) {}
        return input.messages
      }
      await turn([user("u1", "go")])
      const compaction: any = { model: { providerID: profileId }, sessionID: "chat", messages: [user("u1", "go"), { id: "a1", role: "assistant", content: [{ type: "text", text: "standing by", providerMetadata: { [profileId]: { codexMultiuser: true } } }] }] }
      await registrations.get("compaction")(compaction)
      const { summary, metadata } = compaction.result
      const checkpoint = () => ({
        id: "c1", role: "user", metadata: { keepID: "r1", ...metadata },
        content: [{ type: "text", text: `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\n${summary}\n</summary>\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>` }],
      })
      const before = (await fixture.log()).length
      const messages = await turn([checkpoint()])
      if (repeat) await turn([checkpoint()])
      const started = (await fixture.log()).slice(before).filter((message) => message.method === "turn/start")
      return { messages: messages.slice(1), inputs: started.map((message: any) => message.params.input.at(-1).text) }
    } finally {
      await dispose?.()
      await fixture.dispose()
    }
  }

  test("a subagent's result folded into the checkpoint reaches Codex, once", async () => {
    const { messages, inputs } = await run(`[Synthetic context]: ${RESULT}`, { r1: RESULT }, true)
    expect(messages.map((message: any) => message.id)).toEqual(["r1"])
    expect(inputs).toEqual([RESULT])
  })

  test("after a restart, when the plugin never saw it: from the checkpoint's own text", async () => {
    const { messages, inputs } = await run(`[Assistant tool call]: bash({})\n[Tool result]: "ok"\n\n[Synthetic context]: ${RESULT}`, {})
    expect(messages).toHaveLength(1)
    expect(inputs).toEqual([RESULT])
  })

  test("nothing left to answer: nothing is put back", async () => {
    const { messages, inputs } = await run(`[Synthetic context]: ${RESULT}\n\n[Assistant]: got it`, { r1: RESULT })
    expect(messages).toEqual([])
    expect(inputs).toEqual([])
  })

  test("a wake-up stays a wake-up: its text is never sent to Codex", async () => {
    const { messages, inputs } = await run(`[Synthetic context]: ${WAKE_TEXT}`, { r1: WAKE_TEXT })
    expect(messages.map((message: any) => message.id)).toEqual(["r1"])
    expect(inputs.join()).not.toContain(WAKE_TEXT)
  })
})

test("a subagent's result (synthetic) steers into Codex's turn like the user's own messages", async () => {
  const fixture = await serverFixture({})
  const register = () => Promise.resolve({ dispose: async () => {} })
  const event = (id: string, type: string, payload: any) => ({
    type: "session.inbox.enqueued", location: { directory: fixture.dir },
    data: { sessionID: "chat", inboxID: id, item: { type, delivery: "steer", payload } },
  })
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath: `${fixture.dir}/registry/registry.json` },
    provider: { transform: register, reload: async () => {} },
    agent: { transform: register },
    tool: { transform: register },
    aisdk: { hook: register },
    session: { hook: register },
    rpc: { register },
    event: {
      async *subscribe() {
        yield event("result", "synthetic", { text: "<background-result>RESULT-ALPHA</background-result>" })
        yield event("typed", "user", { text: "send now" })
        yield event("attached", "user", { text: "with a file", files: [{}] })
      },
    },
  }
  const steered: [string, string][] = []
  const steer = spyOn(CodexBridge.prototype, "steerSession").mockImplementation(async (_sessionID: string, id: string, text: string) => {
    steered.push([id, text])
    return true
  })
  await mkdir(fixture.profile.codexHome)
  let dispose: Awaited<ReturnType<typeof setupCodex>> | undefined
  try {
    dispose = await setupCodex(context as unknown as Parameters<typeof setupCodex>[0], fixture.serverOptions)
    const start = Date.now()
    while (steered.length < 2 && Date.now() - start < 2_000) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(steered).toEqual([["result", "<background-result>RESULT-ALPHA</background-result>"], ["typed", "send now"]])
  } finally {
    steer.mockRestore()
    await dispose?.()
    await fixture.dispose()
  }
})
