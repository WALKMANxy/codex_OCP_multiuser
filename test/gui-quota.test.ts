// The 2.6 GUI (gui/init.ts) run against a fake OpenCode host: an older rate-limit snapshot must
// never replace a newer one in the popover.
import { beforeEach, describe, expect, mock, test } from "bun:test"

type Call = { method: string; input: Record<string, any> }
type Handler = (input: Record<string, any>) => unknown | Promise<unknown>

// Any property is a function that returns another such proxy: covers host APIs the test doesn't model.
const anything = (): any =>
  new Proxy(function () {}, {
    get: (_t, prop) => (prop === "then" ? undefined : anything()),
    apply: () => anything(),
  })

// ui.text(...) keeps its string; every other ui call keeps its children so the tree can be searched.
const uiProxy = new Proxy(
  {},
  {
    get: (_t, name: string) =>
      (...args: any[]) =>
        name === "text" ? { t: "text", text: String(args[0]) } : { t: name, args },
  },
)
mock.module("@opencode/ui", () => ({ default: uiProxy }))
mock.module("@opencode/plugin", () => ({ default: { defineWindow: (fn: any) => fn } }))

const texts = (node: any, out: string[] = []): string[] => {
  if (Array.isArray(node)) for (const n of node) texts(n, out)
  else if (node && typeof node === "object") {
    if (node.t === "text") out.push(node.text)
    else if (node.args) texts(node.args, out)
  }
  return out
}

const PID = "codex-work"
const SID = "ses_1"
const DIR = "D:/proj"

interface Host {
  calls: Call[]
  handlers: Record<string, Handler>
  emit(name: string, data: unknown): void
  now: number
  renderMenu(): string[]
  menuTree(): any
  pillTitle(): string | undefined
  pillLabel(): string | undefined
}

async function boot(handlers: Record<string, Handler>): Promise<Host> {
  const calls: Call[] = []
  const listeners: ((evt: any) => void)[] = []
  let pill: any
  const host: Host = {
    calls,
    handlers,
    now: 1_000_000,
    emit: (name, data) => listeners.forEach((l) => l({ type: `rpc.codex-multiuser.${name}`, data })),
    renderMenu: () => texts(pill.renderMenu({}, { sessionId: SID, directory: DIR })),
    menuTree: () => pill.renderMenu({}, { sessionId: SID, directory: DIR }),
    pillTitle: () => pill.show({ sessionId: SID, directory: DIR })?.title,
    pillLabel: () => pill.show({ sessionId: SID, directory: DIR })?.label,
  }
  const services: Record<string, any> = {
    Server: {
      RpcAsync: async (_id: string, method: string, input: Record<string, any>) => {
        calls.push({ method, input })
        const h = handlers[method]
        if (!h) return { ok: false, status: 500, json: { message: `no ${method}` } }
        try {
          return { ok: true, status: 200, json: { output: await h(input) } }
        } catch (err) {
          return { ok: false, status: 500, json: { message: String(err) } }
        }
      },
      RequestAsync: async () => ({ ok: false, status: 500, json: {} }),
      EncodeUri: encodeURIComponent,
      OnEvent: () => ({ Connect: (cb: any) => listeners.push(cb) }),
    },
    Composer: { Model: () => ({ providerId: PID, modelId: "sonnet" }), Directory: () => DIR, SetModel: () => {} },
    Sessions: { Routed: () => ({ id: SID, directory: DIR }), RoutedChanged: { Connect: () => {} } },
    Models: { Changed: { Connect: () => {} } },
    System: { Now: () => host.now },
  }
  const ctx = new Proxy(
    {
      GetService: (name: string) => services[name] ?? anything(),
      CreateSignal: () => {
        let v = 0
        return { Fire: () => v++, Version: () => v }
      },
      AddComposerPill: (opts: any) => {
        pill = opts
        return { Refresh: () => {} }
      },
      Disposing: { Connect: () => {} },
    } as Record<string, any>,
    { get: (t, p: string) => (p in t ? t[p] : anything()) },
  )
  const mod = await import(`../gui/init.ts?boot=${Math.random()}`)
  mod.default(ctx)
  await settle()
  return host
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
}

const usage = (fetchedAt: number, used: number, error: string | null = null) => ({
  profileId: PID,
  fetchedAt,
  primary: fetchedAt ? { usedPercent: used, windowMinutes: 300, resetsAt: null } : null,
  secondary: null,
  planType: "plus",
  credits: null,
  resetCredits: 0,
  limitReached: null,
  error,
})

const baseHandlers = (): Record<string, Handler> => ({
  listProfiles: () => ({ profiles: [{ id: PID, name: "Work", codexHome: "x" }] }),
  chatState: () => ({ sessionID: SID, profileId: PID }),
  getActivity: () => ({ items: [] }),
  accountStatus: () => ({ status: "signed-in" }),
  getChatDefaults: () => ({ codeMode: false, fast: false, remember: false }),
  sandboxReadiness: () => ({ ready: true }),
  runningCommands: () => ({ commands: [] }),
})

describe("2.6 GUI rate limits", () => {
  let handlers: Record<string, Handler>
  beforeEach(() => {
    handlers = baseHandlers()
  })

  test("a late answer doesn't replace a newer pushed snapshot", async () => {
    let release!: () => void
    handlers.getUsage = () => new Promise((r) => (release = () => r(usage(10, 11))))
    const h = await boot(handlers)
    h.renderMenu()
    await settle()
    h.emit("usageChanged", usage(20, 64))
    release()
    await settle()
    const shown = h.renderMenu()
    expect(shown).toContain("64% used")
    expect(shown).not.toContain("11% used")
  })

  test("an older push doesn't replace a newer answer", async () => {
    handlers.getUsage = () => usage(30, 50)
    const h = await boot(handlers)
    h.renderMenu()
    await settle()
    h.emit("usageChanged", usage(20, 5))
    await settle()
    const shown = h.renderMenu()
    expect(shown).toContain("50% used")
    expect(shown).not.toContain("5% used")
  })
})

describe("running agents and commands on the pill", () => {
  const item = (id: string, kind: string, label = "x") => ({ id, kind, label, startedAt: 1, tools: 0 })

  test("a first request that failed (plugins still loading) is made again", async () => {
    const handlers = baseHandlers()
    let asked = 0
    handlers.getActivity = () => {
      if (++asked === 1) throw new Error("not loaded yet")
      return { items: [item("a", "subagent"), item("b", "subagent")] }
    }
    const h = await boot(handlers)
    h.pillLabel()
    await settle()
    expect(h.pillLabel()).not.toContain("agents")
    await new Promise((r) => setTimeout(r, 1_600))
    await settle()
    expect(asked).toBe(2)
    expect(h.pillLabel()).toContain("2 agents")
  })
})
