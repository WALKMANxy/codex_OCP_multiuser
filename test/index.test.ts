import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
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
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }) },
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
    expect(rules.map((rule) => rule.effect)).toEqual(["allow", "ask", "deny"])

    const profileId = fixture.profile.id
    const sessionID = "chat"
    const rpc = registrations.get("rpc")
    expect(await rpc.chatState({ profileId, sessionID })).toEqual({ fast: false, mode: "auto", codeMode: true })
    await rpc.setFast({ profileId, sessionID, fast: true })
    expect(await rpc.chatState({ profileId, sessionID })).toEqual({ fast: true, mode: "auto", codeMode: true })
    await expect(rpc.logout({ profileId })).rejects.toThrow("Confirm")
    const messages = [{ role: "user", id: "message", content: [{ type: "text", text: "Write a short title" }] }]
    const title = { model: { providerID: profileId }, messages }
    registrations.get("title")(title)
    expect(title).toMatchObject({ result: "Write a short title" })
    const contextInput = {
      model: { providerID: profileId }, sessionID,
      messages: [{ role: "user", id: "earlier", content: [{ type: "text", text: "Earlier" }] }, { role: "assistant", content: [] }, ...messages],
    }
    registrations.get("context")(contextInput)
    // Every user message carries its ID, not just the latest.
    expect(contextInput.messages.map((message: any) => message.providerMetadata?.codexMultiuser?.messageId)).toEqual(["earlier", undefined, "message"])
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
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }) },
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
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }) },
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

test("OpenCode's compaction also compacts the Codex thread when the chat is idle, never over a running turn", async () => {
  const fixture = await serverFixture({
    handlers: { "thread/compact/start": { result: {}, steps: [{ notify: { method: "thread/compacted", params: { threadId: "$THREAD", turnId: "t" } } }] } },
    turns: [[{ complete: "completed" }], [{ waitInterrupt: true }, { complete: "interrupted" }]],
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
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }) },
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
    const send = (id: string) => (binding as any).language.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: id }] }],
      headers: { "x-opencode-session-id": "chat", "x-opencode-user-message-id": id, "x-opencode-request-kind": "primary" },
    })
    const compaction = async () => {
      const input: any = { model: { providerID: profileId }, sessionID: "chat", messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }
      await registrations.get("compaction")(input)
      expect(input.result.summary).toContain("hello")
    }
    const compactions = async () => (await fixture.log()).filter((message) => message.method === "thread/compact/start").length
    for await (const _ of (await send("u1")).stream) {}
    await compaction()
    expect(await compactions()).toBe(1)

    const { stream } = await send("u2")
    const reader = stream.getReader()
    while ((await fixture.log()).filter((message) => message.method === "turn/start").length < 2) await new Promise((r) => setTimeout(r, 10))
    await compaction()
    expect(await compactions()).toBe(1)
    await reader.cancel()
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
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Test chat", location: { directory: fixture.dir } }) },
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
