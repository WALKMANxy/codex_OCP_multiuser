import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { setupCodex } from "../src/index.js"
import { CodexMultiuserRpc } from "../src/rpc.js"
import { serverFixture } from "./server-fixture.js"

const limits = {
  limitId: "codex",
  primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_900_000_000 },
  secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_900_500_000 },
  credits: null,
  planType: "plus",
  rateLimitReachedType: null,
}

let fixture: Awaited<ReturnType<typeof serverFixture>>
let dispose: (() => Promise<void>) | undefined
let rpc: Record<string, (input?: any) => Promise<any>>
let events: { name: string; data: any }[]
let registryPath: string

async function rejects(p: Promise<unknown>, match: RegExp): Promise<void> {
  const err = await p.then(() => new Error("resolved"), (e: Error) => e)
  expect(err.message).toMatch(match)
}

async function start(extra: Record<string, unknown> = {}) {
  fixture = await serverFixture({
    models: [{
      id: "gpt-test", model: "gpt-test", displayName: "Test", hidden: false, isDefault: true,
      defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }],
    }],
    handlers: {
      "account/rateLimits/read": { result: { rateLimits: limits, rateLimitResetCredits: { availableCount: 1 } } },
      "account/login/start": { result: { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.example.test/authorize?state=x" } },
      "account/login/cancel": { result: {} },
      "account/logout": { result: {} },
      ...extra,
    },
  })
  registryPath = join(fixture.dir, "opencode", "codex-multiuser.json")
  events = []
  const registrations = new Map<string, any>()
  const register = (key: string, value: any, extra?: any) => {
    registrations.set(key, value)
    return Promise.resolve({ dispose: async () => { registrations.delete(key) }, ...extra })
  }
  const context = {
    location: { directory: fixture.dir },
    options: { homeDir: fixture.dir, registryPath },
    provider: { transform: (fn: any) => register("provider", fn), reload: async () => {} },
    agent: { transform: (fn: any) => register("agent", fn) },
    aisdk: { hook: register },
    session: { hook: register, get: async () => ({ title: "Chat", agent: "build", location: { directory: fixture.dir } }) },
    rpc: {
      register: (def: any, methods: any) => {
        expect(def).toBe(CodexMultiuserRpc)
        return register("rpc", methods, { events: { emit: async (name: string, data: any) => { events.push({ name, data }) } } })
      },
    },
    event: { async *subscribe() {} },
  }
  await mkdir(fixture.profile.codexHome)
  dispose = await setupCodex(context as any, fixture.serverOptions)
  rpc = registrations.get("rpc")
}

beforeEach(() => start())

afterEach(async () => {
  await dispose?.()
  dispose = undefined
  await fixture.dispose()
})

test("every RPC method in the schema has a handler", () => {
  const methods = [
    "listProfiles", "addProfile", "removeProfile", "accountStatus", "startLogin", "loginState", "cancelLogin", "logout",
    "chatState", "setMode", "setCodeMode", "sandboxReadiness", "setupSandbox", "setFast", "resetSession", "compactSession",
    "getUsage", "refreshModels", "getActivity", "stopCommand", "runningCommands", "getChatDefaults", "setChatDefaults", "suggestProfile",
  ]
  expect(Object.keys(rpc).sort()).toEqual([...methods].sort())
})

test("listProfiles puts the default Codex home first and protects it", async () => {
  const { profiles } = await rpc.listProfiles({})
  expect(profiles[0]).toMatchObject({ id: "codex-default", kind: "default", removable: false })
  await rejects(rpc.removeProfile({ profileId: "codex-default" }), /can't be removed/)
})

test("suggestProfile mirrors the Claude naming and flags problems", async () => {
  expect(await rpc.suggestProfile({ name: "Work" })).toEqual({ id: "codex-work", codexHome: join(fixture.dir, ".codex-work"), error: null })
  expect(await rpc.suggestProfile({ id: "codex1" })).toEqual({ id: "codex1", codexHome: join(fixture.dir, ".codex1"), error: null })
  expect((await rpc.suggestProfile({ id: "codex-default" })).error).toMatch(/reserved/)
  expect((await rpc.suggestProfile({ id: "Bad Id" })).error).toBeTruthy()
})

test("addProfile and removeProfile manage extra homes and announce the change", async () => {
  const added = await rpc.addProfile({ name: "Work" })
  expect(added).toMatchObject({ id: "codex-work", kind: "custom", removable: true })
  expect(existsSync(join(fixture.dir, ".codex-work"))).toBe(true)
  expect((await rpc.listProfiles({})).profiles.map((p: any) => p.id)).toEqual(["codex-default", "codex-work"])
  expect(events.some((e) => e.name === "profilesChanged")).toBe(true)
  const removed = await rpc.removeProfile({ profileId: "codex-work", deleteHome: true })
  expect(removed.deletedHome).toBe(true)
  expect(removed.profiles.map((p: any) => p.id)).toEqual(["codex-default"])
  expect(existsSync(join(fixture.dir, ".codex-work"))).toBe(false)
  expect(existsSync(fixture.profile.codexHome)).toBe(true)
})

test("accountStatus reports the signed-in account", async () => {
  expect(await rpc.accountStatus({ profileId: "codex-default" })).toEqual({
    type: "chatgpt", email: "alice@example.com", plan: "plus", signInRequired: false,
  })
  await rejects(rpc.accountStatus({ profileId: "nope" }), /Unknown Codex profile/)
})

test("sign-in RPCs: browser link, state, cancel; API key must not be empty; default sign-out needs confirmation", async () => {
  await rejects(rpc.startLogin({ profileId: "codex-default", method: "apiKey", apiKey: " " }), /API key/)
  const started = await rpc.startLogin({ profileId: "codex-default", method: "chatgpt" })
  expect(started).toMatchObject({ phase: "awaiting_browser", url: "https://auth.example.test/authorize?state=x" })
  expect((await rpc.loginState({ profileId: "codex-default" })).phase).toBe("awaiting_browser")
  expect(await rpc.cancelLogin({ profileId: "codex-default" })).toEqual({ ok: true })
  const start = Date.now()
  while ((await rpc.loginState({ profileId: "codex-default" })).phase === "awaiting_browser" && Date.now() - start < 3000) {
    await new Promise((r) => setTimeout(r, 10))
  }
  expect((await rpc.loginState({ profileId: "codex-default" })).phase).toBe("cancelled")
  expect(events.filter((e) => e.name === "loginChanged").map((e) => e.data.phase)).toEqual(["awaiting_browser", "cancelled"])
  await rejects(rpc.logout({ profileId: "codex-default" }), /Confirm/)
  expect(await rpc.logout({ profileId: "codex-default", confirmDefault: true })).toEqual({ ok: true })
})

test("chat RPCs: mode, OpenCode tools, Fast, reset", async () => {
  const base = { profileId: "codex-default", sessionID: "chat-1" }
  expect(await rpc.chatState(base)).toEqual({ fast: false, mode: "auto", codeMode: true })
  expect((await rpc.setMode({ ...base, mode: "full-access" })).mode).toBe("full-access")
  expect((await rpc.setCodeMode({ ...base, codeMode: false })).codeMode).toBe(false)
  expect(await rpc.setFast({ ...base, fast: true })).toEqual({ fast: true })
  expect(await rpc.chatState(base)).toEqual({ fast: true, mode: "full-access", codeMode: false })
  expect(await rpc.resetSession(base)).toEqual({ ok: true })
  // Remember is off: picks never change the defaults.
  expect(await rpc.getChatDefaults({})).toEqual({ codeMode: true, mode: "auto", fast: false, remember: false })
})

test("chat defaults are stored in the plugin registry, outside the Codex home", async () => {
  expect(await rpc.getChatDefaults({})).toEqual({ codeMode: true, mode: "auto", fast: false, remember: false })
  expect(await rpc.setChatDefaults({ mode: "ask", remember: true })).toEqual({ codeMode: true, mode: "ask", fast: false, remember: true })
  expect(JSON.parse(await readFile(registryPath, "utf8")).chatDefaults).toMatchObject({ mode: "ask", remember: true })
  await rejects(rpc.setChatDefaults({ mode: "yolo" }), /Unknown mode/)
  await rejects(rpc.setChatDefaults({ fast: "yes" }), /true or false/)
  // With remember on, a pick in a chat becomes the default.
  await rpc.setFast({ profileId: "codex-default", sessionID: "chat-2", fast: true })
  expect((await rpc.getChatDefaults({})).fast).toBe(true)
  expect(existsSync(join(fixture.profile.codexHome, "codex-multiuser.json"))).toBe(false)
})

test("getUsage returns limits and pushes usageChanged; never consumes the free reset", async () => {
  const usage = await rpc.getUsage({ profileId: "codex-default" })
  expect(usage).toMatchObject({ primary: { usedPercent: 12 }, secondary: { usedPercent: 40 }, resetCredits: 1, error: null })
  expect(events.find((e) => e.name === "usageChanged")?.data.profileId).toBe("codex-default")
  await rpc.getUsage({ profileId: "codex-default", force: true })
  const log = await fixture.log()
  expect(log.filter((m) => m.method === "account/rateLimits/read")).toHaveLength(2)
  expect(log.some((m) => String(m.method).includes("rateLimitResetCredit"))).toBe(false)
})

test("sandbox RPCs answer on every platform", async () => {
  const { status } = await rpc.sandboxReadiness({ profileId: "codex-default" })
  expect(["ready", "notConfigured", "updateRequired", "unknown"]).toContain(status)
  if (process.platform !== "win32") expect(await rpc.setupSandbox({ profileId: "codex-default", mode: "unelevated" })).toEqual({ ok: false })
})

test("compactSession refuses a chat without a Codex thread", async () => {
  await rejects(rpc.compactSession({ profileId: "codex-default", sessionID: "chat-9" }), /no Codex thread/)
  await rejects(rpc.compactSession({ profileId: "nope", sessionID: "chat-9" }), /Unknown Codex profile/)
})

test("loginChanged reports a browser sign-in finished by account/login/completed, without polling", async () => {
  await dispose?.()
  await fixture.dispose()
  await start({
    "account/login/start": {
      result: { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.example.test/authorize?state=x" },
      steps: [{ sleep: 50 }, { notify: { method: "account/login/completed", params: { loginId: "login-1", success: true, error: null } } }],
    },
  })
  await rpc.startLogin({ profileId: "codex-default", method: "chatgpt" })
  const begin = Date.now()
  while (!events.some((e) => e.name === "loginChanged" && e.data.phase === "succeeded") && Date.now() - begin < 3000) {
    await new Promise((r) => setTimeout(r, 10))
  }
  expect(events.filter((e) => e.name === "loginChanged").map((e) => e.data)).toEqual([
    { profileId: "codex-default", phase: "awaiting_browser", url: "https://auth.example.test/authorize?state=x" },
    { profileId: "codex-default", phase: "succeeded" },
  ])
})
