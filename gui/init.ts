// Codex Multiuser: OpenCode Desktop GUI (Psychoscript, contract 1.22).
// The composer pill + Codex controls popover, the profile manager, add-profile and remove-profile
// dialogs, and the palette/slash commands. Everything talks to the server half over the
// `codex-multiuser` RPC (src/rpc.ts) and its `rpc.codex-multiuser.*` events.
import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

// ---------------------------------------------------------------------------------------------
// RPC shapes (mirrors src/rpc.ts; the GUI folder is loaded on its own, so it cannot import it)
// ---------------------------------------------------------------------------------------------

type Mode = "ask" | "auto" | "full-access" | "plan"
type LoginMethod = "chatgpt" | "chatgptDeviceCode" | "apiKey"
type LoginPhase = "idle" | "starting" | "awaiting_browser" | "verifying" | "succeeded" | "cancelled" | "failed"
type Sandbox = "ready" | "notConfigured" | "updateRequired" | "unknown"

interface Profile {
  id: string
  name: string
  codexHome: string
  kind: "default" | "config" | "custom" | "discovered"
  removable: boolean
}
interface Account {
  type: string | null
  email: string | null
  plan: string | null
  signInRequired: boolean
}
interface Login {
  phase: LoginPhase
  url?: string
  userCode?: string
  message?: string
}
interface ChatState {
  fast: boolean
  mode: Mode
  codeMode: boolean
  activeCodeMode?: boolean
  resetRequired?: boolean
}
interface ChatDefaults {
  codeMode: boolean
  mode: Mode
  fast: boolean
  remember: boolean
}
interface Suggestion {
  id: string
  codexHome: string
  error: string | null
}
interface UsageWindow {
  usedPercent: number
  windowMinutes: number | null
  /** Unix seconds. */
  resetsAt: number | null
}
interface Usage {
  profileId: string
  /** Epoch ms of the snapshot; 0 when nothing is known yet. */
  fetchedAt: number
  primary: UsageWindow | null
  secondary: UsageWindow | null
  planType: string | null
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null
  resetCredits: number
  limitReached: string | null
  error: string | null
}
/** A Codex subagent or command running now in a chat (live status from the server; never stored). */
interface Activity {
  id: string
  kind: "subagent" | "command"
  label: string
  description?: string
  startedAt: number
  tools: number
  lastAction?: string
  /** A command: the subagent running it (absent for the chat's own commands). */
  agent?: string
  /** A command: when it last printed anything (absent while it prints). */
  quietSince?: number
}

const RPC_ID = "codex-multiuser"
const QUOTA_STEP = 5

const MODES: { id: Mode; label: string; detail: string }[] = [
  { id: "ask", label: "Ask", detail: "Asks before every edit and every command not known to be safe." },
  { id: "auto", label: "Auto", detail: "Codex default: works in the project, asks to go outside it." },
  { id: "full-access", label: "Full access", detail: "No sandbox and no prompts. Use with care." },
  { id: "plan", label: "Plan", detail: "Plans first, read-only, then asks to carry it out." },
]
const MODE_LABEL: Record<Mode, string> = { ask: "Ask", auto: "Auto", "full-access": "Full access", plan: "Plan" }
const LOGIN_ACTIVE: ReadonlySet<LoginPhase> = new Set<LoginPhase>(["starting", "awaiting_browser", "verifying"])

// ---------------------------------------------------------------------------------------------
// Formatting helpers (ported from src/gui.tsx and src/usage-format.ts)
// ---------------------------------------------------------------------------------------------

/** "2 agents", "1 command", "3 running" (agents and commands). */
function runningLabel(items: Activity[]): string {
  const n = items.length
  if (items.every((item) => item.kind === "subagent")) return `${n} ${n === 1 ? "agent" : "agents"}`
  if (items.every((item) => item.kind === "command")) return `${n} ${n === 1 ? "command" : "commands"}`
  return `${n} running`
}

/** `45s`, `4m 12s`, `1h 3m`. */
function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  const message = (e as { message?: unknown } | null)?.message
  return typeof message === "string" && message ? message : String(e)
}

function windowLabel(w: UsageWindow | null, fallback: string): string {
  const minutes = w?.windowMinutes
  if (!minutes) return fallback
  if (minutes % 10080 === 0) return minutes === 10080 ? "Weekly" : `${minutes / 10080} weeks`
  if (minutes % 1440 === 0) return `${minutes / 1440} d`
  if (minutes % 60 === 0) return `${minutes / 60} h`
  return `${minutes} min`
}

function resetText(resetsAt: number | null, now: number): string {
  if (!resetsAt) return ""
  const ms = resetsAt * 1000 - now
  if (ms <= 0) return "resets now"
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `resets in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `resets in ${hours} h ${minutes % 60} min`
  return `resets ${new Date(resetsAt * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`
}

function usageLines(u: Usage, now: number): string[] {
  const lines: string[] = []
  for (const [w, fallback] of [[u.primary, "5 h"], [u.secondary, "Weekly"]] as const) {
    if (!w) continue
    const reset = resetText(w.resetsAt, now)
    lines.push(`${windowLabel(w, fallback)}: ${Math.round(w.usedPercent)}% used${reset ? `, ${reset}` : ""}`)
  }
  if (u.credits && (u.credits.hasCredits || u.credits.unlimited)) lines.push(`Credits: ${u.credits.unlimited ? "unlimited" : (u.credits.balance ?? "available")}`)
  if (u.resetCredits > 0) lines.push(`Free resets available: ${u.resetCredits} (never used automatically)`)
  return lines
}

const barTone = (used: number): "success" | "warning" | "danger" => (used >= 90 ? "danger" : used >= 75 ? "warning" : "success")

// ---------------------------------------------------------------------------------------------
// Window half
// ---------------------------------------------------------------------------------------------

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Dialog = ctx.GetService("Dialog")
  const Popover = ctx.GetService("Popover")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const Models = ctx.GetService("Models")
  const System = ctx.GetService("System")

  // One signal drives every redraw: state changes Fire() it, and the pill is refreshed.
  const changed = ctx.CreateSignal()
  let pill: Contribution | undefined
  let disposed = false
  const bump = () => {
    if (disposed) return
    changed.Fire()
    pill?.Refresh()
  }
  const toastError = (title: string, err: unknown) => Toast.Error(title, fmtErr(err))

  // -------------------------------------------------------------------------- RPC
  // `POST /api/rpc/<id>/<method>` takes `{ input }` and answers `{ output }` (sometimes under
  // `data`). RpcAsync wraps the input itself; if a host build doesn't (a 400 from the schema),
  // retry once with an explicit `{ input }` body.
  let rawRequestFallback = false
  async function rpc<T>(method: string, input: Record<string, unknown>, directory?: string): Promise<T> {
    const opts = directory ? { directory } : undefined
    const direct = () => {
      const q = directory ? `?location%5Bdirectory%5D=${Server.EncodeUri(directory)}` : ""
      return Server.RequestAsync<any>("POST", `/api/rpc/${RPC_ID}/${method}${q}`, { input })
    }
    let res = rawRequestFallback ? await direct() : await Server.RpcAsync<any>(RPC_ID, method, input, opts)
    if (!res.ok && res.status === 400 && !rawRequestFallback) {
      const retry = await direct()
      if (retry.ok) rawRequestFallback = true
      res = retry
    }
    const body = res.json as any
    if (!res.ok) {
      const msg = body?.message ?? body?.error?.message ?? body?.data?.message ?? (typeof body?.error === "string" ? body.error : undefined) ?? res.error ?? res.text
      throw new Error(typeof msg === "string" && msg ? msg : `RPC ${method} failed (${res.status})`)
    }
    if (body && typeof body === "object") {
      if ("output" in body) return body.output as T
      if (body.data && typeof body.data === "object" && "output" in body.data) return body.data.output as T
    }
    return body as T
  }

  // -------------------------------------------------------------------------- state
  let profiles: Profile[] | undefined
  let profilesPromise: Promise<Profile[] | undefined> | undefined
  let defaults: ChatDefaults | undefined
  const chats = new Map<string, ChatState>()
  const accounts = new Map<string, Account>()
  const logins = new Map<string, Login>()
  const usages = new Map<string, Usage>()
  const usageLoading = new Set<string>()
  const sandboxes = new Map<string, Sandbox>()
  const requested = new Set<string>()
  /** Running subagents/commands per chat; a newer push always beats an older fetch. */
  const activities = new Map<string, Activity[]>()
  const activityGen = new Map<string, number>()

  const key = (sid: string, pid: string) => `${sid}\0${pid}`
  const isProfile = (id: string | undefined): id is string => !!id && !!profiles?.some((p) => p.id === id)
  const profileName = (id: string) => profiles?.find((p) => p.id === id)?.name ?? id
  const currentSessionId = () => Sessions.Routed()?.id
  const currentDirectory = () => Sessions.Routed()?.directory || Composer.Directory() || undefined
  const composerProfile = (): string | undefined => {
    const pid = Composer.Model()?.providerId
    return isProfile(pid) ? pid : undefined
  }

  const bumpActivity = (k: string) => {
    const next = (activityGen.get(k) ?? 0) + 1
    activityGen.set(k, next)
    return next
  }
  const loadActivity = (sid: string, pid: string, directory?: string) => {
    if (!sid || !pid) return
    const k = key(sid, pid)
    const gen = bumpActivity(k)
    void rpc<{ items: Activity[] }>("getActivity", { profileId: pid, sessionID: sid }, directory).then(
      ({ items }) => {
        if (activityGen.get(k) !== gen) return
        activities.set(k, items)
        bump()
      },
      () => {},
    )
  }

  const loadProfiles = (directory?: string, force = false): Promise<Profile[] | undefined> => {
    if (profilesPromise && !force) return profilesPromise
    const p: Promise<Profile[] | undefined> = rpc<{ profiles: Profile[] }>("listProfiles", {}, directory)
      .then(
        ({ profiles: list }) => {
          profiles = list
          bump()
          return list
        },
        () => undefined,
      )
      .finally(() => {
        if (profilesPromise === p) profilesPromise = undefined
      })
    profilesPromise = p
    return p
  }
  const loadDefaults = (directory?: string) =>
    rpc<ChatDefaults>("getChatDefaults", {}, directory).then(
      (d) => {
        defaults = d
        bump()
      },
      () => {},
    )

  const refreshAccount = (pid: string, directory?: string) =>
    rpc<Account>("accountStatus", { profileId: pid }, directory).then(
      (a) => {
        accounts.set(pid, a)
        bump()
      },
      () => {},
    )

  const loadUsage = async (pid: string, directory?: string, force = false): Promise<Usage | undefined> => {
    usageLoading.add(pid)
    bump()
    try {
      const u = await rpc<Usage>("getUsage", { profileId: pid, force }, directory)
      usages.set(pid, u)
      return u
    } catch (err) {
      if (force) toastError("Couldn't read the rate limits", err)
      return undefined
    } finally {
      usageLoading.delete(pid)
      bump()
    }
  }

  const loadChat = (sid: string, pid: string, directory?: string) =>
    rpc<ChatState>("chatState", { profileId: pid, sessionID: sid }, directory).then(
      (s) => {
        chats.set(key(sid, pid), s)
        bump()
      },
      () => {},
    )

  const loadSandbox = (pid: string, directory?: string) =>
    rpc<{ status: Sandbox }>("sandboxReadiness", { profileId: pid }, directory).then(
      ({ status }) => {
        sandboxes.set(pid, status)
        bump()
      },
      () => {},
    )

  // -------------------------------------------------------------------------- sign-in
  /** Applies a sign-in state; the step from running to done shows the toast and refreshes the account. */
  const applyLogin = (pid: string, state: Login, directory?: string) => {
    const was = logins.get(pid)?.phase ?? "idle"
    logins.set(pid, state)
    if (LOGIN_ACTIVE.has(state.phase)) ensureLoginPoll(pid, directory)
    bump()
    if (!LOGIN_ACTIVE.has(was) || LOGIN_ACTIVE.has(state.phase)) return
    if (state.phase === "succeeded") {
      Toast.Success(`${profileName(pid)}: signed in`)
      void refreshAccount(pid, directory)
      void loadUsage(pid, directory, true)
    } else if (state.phase === "failed") {
      Toast.Error("Sign-in failed", state.message)
    }
  }

  // Backstop for missed `loginChanged` events: polls the sign-in job while it runs.
  const loginPolls = new Map<string, number>()
  function ensureLoginPoll(pid: string, directory?: string) {
    if (loginPolls.has(pid)) return
    const timer = setInterval(() => {
      if (disposed || !LOGIN_ACTIVE.has(logins.get(pid)?.phase ?? "idle")) {
        clearInterval(timer)
        loginPolls.delete(pid)
        return
      }
      void rpc<Login>("loginState", { profileId: pid }, directory).then((state) => applyLogin(pid, state, directory), () => {})
    }, 1_500)
    loginPolls.set(pid, timer)
  }

  const startLogin = async (pid: string, method: LoginMethod, directory?: string, apiKey?: string) => {
    try {
      logins.set(pid, { phase: "starting" })
      bump()
      const state = await rpc<Login>("startLogin", { profileId: pid, method, ...(apiKey !== undefined ? { apiKey } : {}) }, directory)
      applyLogin(pid, state, directory)
      if (state.phase === "awaiting_browser" && state.url && method === "chatgpt") System.OpenExternal(state.url)
    } catch (err) {
      logins.set(pid, { phase: "idle" })
      bump()
      toastError("Couldn't start sign-in", err)
    }
  }

  const promptApiKey = async (pid: string, directory?: string) => {
    const apiKey = await Dialog.PromptAsync({
      title: `OpenAI API key for ${profileName(pid)}`,
      body: "Stored in this profile's own CODEX_HOME.",
      placeholder: "sk-...",
      confirmLabel: "Save key",
      secret: true,
    })
    if (apiKey == null || !apiKey.trim()) return
    await startLogin(pid, "apiKey", directory, apiKey.trim())
  }

  const cancelLogin = (pid: string, directory?: string) =>
    rpc("cancelLogin", { profileId: pid }, directory).then(
      () => applyLogin(pid, { phase: "cancelled" }, directory),
      (err) => toastError("Couldn't cancel sign-in", err),
    )

  // -------------------------------------------------------------------------- events
  const payload = (evt: ServerEvent<any>): any => {
    const d = evt.data
    return d && typeof d === "object" && "data" in d && !("profileId" in d) && !("reason" in d) ? d.data : d
  }
  Server.OnEvent<any>(`rpc.${RPC_ID}.`).Connect((evt) => {
    const name = evt.type.slice(`rpc.${RPC_ID}.`.length)
    const data = payload(evt)
    if (!data) return
    switch (name) {
      case "usageChanged": {
        if (data.profileId) {
          usages.set(data.profileId, data as Usage)
          bump()
        }
        break
      }
      case "activityChanged": {
        if (!data.profileId || !data.sessionID || !Array.isArray(data.items)) return
        const k = key(data.sessionID, data.profileId)
        bumpActivity(k)
        activities.set(k, data.items)
        bump()
        break
      }
      case "profilesChanged": {
        void loadProfiles(currentDirectory(), true)
        break
      }
      case "loginChanged": {
        if (!data.profileId) return
        const { profileId, ...state } = data as Login & { profileId: string }
        applyLogin(profileId, state, currentDirectory())
        break
      }
    }
  })

  // -------------------------------------------------------------------------- composer
  const useProfile = (pid: string): boolean => {
    const current = Composer.Model()
    const ids = Models.List()
      .filter((m) => m.providerId === pid)
      .map((m) => m.modelId)
    if (current && ids.includes(current.modelId)) ids.unshift(current.modelId)
    for (const modelId of ids) {
      try {
        Composer.SetModel(pid, modelId)
        return true
      } catch {}
    }
    return false
  }

  const resolveProfile = async (directory?: string): Promise<string | undefined> => {
    const fromComposer = composerProfile()
    if (fromComposer) return fromComposer
    const list = (await loadProfiles(directory)) ?? profiles ?? []
    if (list.length <= 1) return list[0]?.id
    const picked = await Dialog.SelectAsync({
      title: "Codex: select a profile",
      options: list.map((p) => ({ value: p.id, label: p.name, description: p.codexHome })),
    })
    return picked ?? undefined
  }

  // -------------------------------------------------------------------------- shared UI pieces
  const sectionTitle = (text: string) => ui.text(text, { size: 11, weight: "semibold", color: "text-weak" })
  const hint = (text: string) => ui.text(text, { size: 11, color: "text-weaker", wrap: true })
  const note = (text: string) => ui.text(text, { size: 11, color: "status-warning", wrap: true })
  const alert = (text: string, tone: "danger" | "warning") =>
    ui.row({ gap: 6, pad: 8, radius: 6, fill: "surface-2", align: "start" }, [
      ui.icon(tone === "danger" ? "circle-exclamation" : "warning", { size: 14, tone }),
      ui.text(text, { size: 12, wrap: true, maxLines: 4, grow: 1, shrink: true }),
    ])
  const card = (children: (UiNode | null)[]) => ui.col({ gap: 8, pad: 8, radius: 6, fill: "surface-2" }, children)

  /** Sign-in methods, or the running sign-in (device code, link, cancel). `compact` hides it while signed in. */
  function signInBlock(pid: string, directory: string | undefined, compact: boolean): UiNode | null {
    const login = logins.get(pid)
    const account = accounts.get(pid)
    const active = LOGIN_ACTIVE.has(login?.phase ?? "idle")
    if (!active && !account?.signInRequired && compact) return null
    if (active) {
      const url = login?.url
      return card([
        ui.row({ gap: 6, align: "center" }, [
          ui.text(
            login?.phase === "verifying" ? "Verifying..." : login?.userCode ? "Enter this code in the browser" : "Finish signing in in your browser",
            { size: 12, grow: 1, shrink: true, wrap: true },
          ),
          ui.loader({ size: 14 }),
        ]),
        login?.userCode ? ui.text(login.userCode, { size: 16, weight: "semibold", mono: true, selectable: true }) : null,
        ui.row({ gap: 6, wrap: true }, [
          url ? ui.button({ text: "Open link", icon: "link", size: "small", variant: "neutral", onPress: () => System.OpenExternal(url) }) : null,
          url
            ? ui.button({
                text: "Copy link",
                icon: "copy",
                size: "small",
                variant: "neutral",
                onPress: () => {
                  System.CopyText(url)
                  Toast.Info("Link copied")
                },
              })
            : null,
          ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: () => void cancelLogin(pid, directory) }),
        ]),
      ])
    }
    return card([
      account?.signInRequired ? hint("This profile isn't signed in.") : null,
      ui.row({ gap: 6, wrap: true }, [
        ui.button({ text: "Browser", icon: "lock", size: "small", variant: "contrast", onPress: () => void startLogin(pid, "chatgpt", directory) }),
        ui.button({ text: "Device code", size: "small", variant: "neutral", onPress: () => void startLogin(pid, "chatgptDeviceCode", directory) }),
        ui.button({ text: "API key", size: "small", variant: "neutral", onPress: () => void promptApiKey(pid, directory) }),
      ]),
    ])
  }

  function usageCard(pid: string, directory: string | undefined): UiNode {
    const usage = usages.get(pid)
    const loading = usageLoading.has(pid)
    const now = System.Now()
    const bar = (w: UsageWindow | null, fallback: string, id: string): UiNode | null => {
      if (!w) return null
      const used = Math.max(0, Math.min(100, Math.round(w.usedPercent)))
      const reset = resetText(w.resetsAt, now)
      return ui.col({ key: `win-${id}`, gap: 4 }, [
        ui.row({ gap: 6, align: "center" }, [
          ui.text(windowLabel(w, fallback), { size: 12, weight: "medium", truncate: true, shrink: true }),
          ui.text(`${used}% used`, { size: 11, color: "text-weak", tabular: true }),
          ui.spacer(),
          reset ? ui.text(reset, { size: 11, color: "text-weaker", truncate: true, shrink: true }) : null,
        ]),
        ui.progressBar({ value: used, max: 100, tone: barTone(used), height: 4 }),
      ])
    }
    let body: (UiNode | null)[]
    if (!usage?.fetchedAt) {
      body = [hint(usage?.error ?? (loading ? "Loading..." : "No data yet. Click Refresh."))]
    } else {
      body = [
        bar(usage.primary, "5 h", "primary"),
        bar(usage.secondary, "Weekly", "secondary"),
        usage.limitReached ? note(`Limit reached${usage.limitReached !== "true" ? `: ${usage.limitReached}` : ""}`) : null,
        usage.credits && (usage.credits.hasCredits || usage.credits.unlimited)
          ? hint(`Credits: ${usage.credits.unlimited ? "unlimited" : (usage.credits.balance ?? "available")}`)
          : null,
        usage.resetCredits > 0
          ? hint(`Free limit resets available: ${usage.resetCredits}. The plugin never uses them; redeem one in Codex if you want to.`)
          : null,
      ]
    }
    return ui.col({ gap: 6 }, [
      ui.row({ align: "center" }, [
        sectionTitle("Rate limits"),
        ui.spacer(),
        ui.button({ text: "Refresh", icon: "refresh", size: "small", variant: "ghost", loading, onPress: () => void loadUsage(pid, directory, true) }),
      ]),
      card(body),
    ])
  }

  // -------------------------------------------------------------------------- popover state + actions
  const pop = {
    saving: null as string | null,
    error: null as string | null,
    runningOpen: false,
    stopping: new Set<string>(),
    sandboxSetup: null as "elevated" | "unelevated" | null,
    sandboxFailed: false,
    lastKey: "",
    lastRenderAt: 0,
  }

  async function runPop(what: string, directory: string, fn: () => Promise<unknown>) {
    if (pop.saving) return
    pop.saving = what
    pop.error = null
    bump()
    try {
      await fn()
      if (defaults?.remember) void loadDefaults(directory)
    } catch (err) {
      pop.error = fmtErr(err)
    } finally {
      pop.saving = null
      bump()
    }
  }

  const selectMode = (sid: string, pid: string, dir: string, current: Mode, m: Mode) => {
    if (current === m) return
    void runPop(`mode:${m}`, dir, async () => {
      chats.set(key(sid, pid), await rpc<ChatState>("setMode", { profileId: pid, sessionID: sid, mode: m }, dir))
    })
  }
  const selectCodeMode = (sid: string, pid: string, dir: string, v: boolean) =>
    void runPop("codeMode", dir, async () => {
      chats.set(key(sid, pid), await rpc<ChatState>("setCodeMode", { profileId: pid, sessionID: sid, codeMode: v }, dir))
    })
  const selectFast = (sid: string, pid: string, dir: string, v: boolean, fallback: ChatState) =>
    void runPop("fast", dir, async () => {
      const res = await rpc<{ fast: boolean }>("setFast", { profileId: pid, sessionID: sid, fast: v }, dir)
      chats.set(key(sid, pid), { ...(chats.get(key(sid, pid)) ?? fallback), fast: res.fast })
    })
  const resetChat = (sid: string, pid: string, dir: string) =>
    void runPop("reset", dir, async () => {
      await rpc("resetSession", { profileId: pid, sessionID: sid }, dir)
      await loadChat(sid, pid, dir)
      Toast.Success(`${profileName(pid)}: chat reset`, "The next message starts a new Codex thread.")
    })

  // A command's Stop: Codex ends that process only; the chat and its other work go on.
  async function stopCommand(sid: string, pid: string, dir: string, item: Activity) {
    if (pop.stopping.has(item.id)) return
    pop.stopping.add(item.id)
    bump()
    try {
      const { ok } = await rpc<{ ok: boolean }>("stopCommand", { profileId: pid, sessionID: sid, id: item.id }, dir)
      if (!ok) Toast.Info("The command had already ended")
    } catch (err) {
      toastError("Couldn't stop the command", err)
    } finally {
      pop.stopping.delete(item.id)
      bump()
      loadActivity(sid, pid, dir)
    }
  }

  /** Elevated is Codex's own default (one administrator prompt); unelevated is the fallback without admin rights. */
  async function setupSandbox(pid: string, dir: string, mode: "elevated" | "unelevated") {
    if (pop.sandboxSetup) return
    pop.sandboxSetup = mode
    pop.sandboxFailed = false
    bump()
    try {
      const { ok } = await rpc<{ ok: boolean }>("setupSandbox", { profileId: pid, mode }, dir)
      if (ok) Toast.Success("Windows sandbox set up")
      else pop.sandboxFailed = true
    } catch (err) {
      pop.sandboxFailed = true
      toastError("Couldn't set up the Windows sandbox", err)
    } finally {
      pop.sandboxSetup = null
      bump()
      await loadSandbox(pid, dir)
    }
  }

  // Elapsed times tick once a second while the popover shows the open running list.
  let clockTimer: number | undefined
  const ensureClock = () => {
    if (clockTimer !== undefined) return
    clockTimer = setInterval(() => {
      if (disposed || !pop.runningOpen || System.Now() - pop.lastRenderAt > 2_500) {
        clearInterval(clockTimer)
        clockTimer = undefined
        return
      }
      changed.Fire()
    }, 1_000)
  }

  // -------------------------------------------------------------------------- popover UI
  function renderRunning(items: Activity[], sid: string, pid: string, dir: string): UiNode | null {
    if (items.length === 0) return null
    const now = System.Now()
    if (pop.runningOpen) ensureClock()
    return ui.collapsible(
      {
        title: "Running now",
        badge: runningLabel(items),
        open: pop.runningOpen,
        size: "small",
        onToggle: () => {
          pop.runningOpen = !pop.runningOpen
          bump()
        },
      },
      items.map((item) =>
        ui.col({ key: `act-${item.id}`, gap: 2, py: 4 }, [
          ui.row({ gap: 6, align: "center" }, [
            ui.loader({ size: 12 }),
            ui.text(item.agent ? `${item.agent}: ${item.label}` : item.label, {
              size: 12,
              truncate: true,
              grow: 1,
              shrink: true,
              help: item.description ?? item.label,
            }),
            ui.text(`${formatElapsed(now - item.startedAt)}${item.tools > 0 ? ` · ${item.tools} ${item.tools === 1 ? "tool" : "tools"}` : ""}`, {
              size: 11,
              color: "text-weak",
              tabular: true,
            }),
            item.kind === "command"
              ? ui.button({
                  text: "Stop",
                  size: "small",
                  variant: "neutral",
                  disabled: pop.stopping.has(item.id),
                  onPress: () => void stopCommand(sid, pid, dir, item),
                })
              : null,
          ]),
          item.lastAction ? ui.text(item.lastAction, { size: 11, mono: true, color: "text-weaker", truncate: true, help: item.lastAction }) : null,
          item.quietSince ? ui.text(`No output for ${formatElapsed(now - item.quietSince)}`, { size: 11, mono: true, color: "text-weaker" }) : null,
        ]),
      ),
    )
  }

  function renderSandbox(pid: string, dir: string): UiNode | null {
    const sandbox = sandboxes.get(pid)
    if (sandbox !== "notConfigured" && sandbox !== "updateRequired") return null
    return ui.col({ gap: 6, pad: 8, radius: 6, fill: "surface-2" }, [
      ui.row({ gap: 6, align: "start" }, [
        ui.icon("warning", { size: 14, tone: "warning" }),
        ui.text(
          `${sandbox === "updateRequired" ? "The Windows sandbox needs an update." : "The Windows sandbox isn't set up yet."} Until then, Auto works like Ask and every command that isn't known to be safe asks first.`,
          { size: 12, wrap: true, grow: 1, shrink: true },
        ),
      ]),
      pop.sandboxSetup
        ? hint(pop.sandboxSetup === "elevated" ? "Setting up... approve the administrator prompt if Windows shows one." : "Setting up without administrator rights...")
        : null,
      pop.sandboxFailed && !pop.sandboxSetup ? hint("Setup didn't finish. You can retry, or set up a sandbox that doesn't need administrator rights.") : null,
      ui.row({ gap: 6 }, [
        ui.button({
          text: pop.sandboxFailed ? "Retry" : "Set up",
          size: "small",
          variant: "neutral",
          loading: pop.sandboxSetup === "elevated",
          disabled: pop.sandboxSetup !== null,
          onPress: () => void setupSandbox(pid, dir, "elevated"),
        }),
        pop.sandboxFailed || pop.sandboxSetup === "unelevated"
          ? ui.button({
              text: "Without admin",
              size: "small",
              variant: "neutral",
              loading: pop.sandboxSetup === "unelevated",
              disabled: pop.sandboxSetup !== null,
              onPress: () => void setupSandbox(pid, dir, "unelevated"),
            })
          : null,
      ]),
    ])
  }

  function renderControls(props: ComposerPillProps): UiNode | null {
    void changed.Version()
    const pid = composerProfile()
    if (!pid) return ui.col({ pad: 12 }, [hint("Select a Codex profile in the model picker.")])
    const sid = props.sessionId
    const dir = props.directory
    pop.lastRenderAt = System.Now()

    // Refresh chat state, activity, account, usage and sandbox each time the popover changes target.
    const target = key(sid, pid)
    if (pop.lastKey !== target) {
      pop.lastKey = target
      pop.error = null
      pop.sandboxFailed = false
      void loadChat(sid, pid, dir)
      loadActivity(sid, pid, dir)
      void refreshAccount(pid, dir)
      void loadUsage(pid, dir)
      void loadSandbox(pid, dir)
    }

    const chat = chats.get(target)
    const account = accounts.get(pid)
    const login = logins.get(pid)
    const info = profiles?.find((p) => p.id === pid)
    const mode: Mode = chat?.mode ?? defaults?.mode ?? "auto"
    const codeMode = chat?.codeMode ?? defaults?.codeMode ?? true
    const fast = chat?.fast ?? defaults?.fast ?? false
    const running = activities.get(target) ?? []
    const busy = pop.saving !== null

    let statusText = ""
    let dot: Color = "text-weaker"
    if (login && LOGIN_ACTIVE.has(login.phase)) [statusText, dot] = ["Signing in", "status-warning"]
    else if (account?.signInRequired) [statusText, dot] = ["Sign in required", "status-warning"]
    else if (pop.error) [statusText, dot] = ["Error", "status-danger"]
    else if (account) [statusText, dot] = [account.email ?? "Signed in", "status-success"]

    const modeMeta = MODES.find((m) => m.id === mode) ?? MODES[1]

    return ui.col({ key: "cxm-panel", gap: 12, pt: 4, px: 8, pb: 8, w: "full" }, [
      // Status header
      ui.row({ gap: 8, align: "center", help: info?.codexHome }, [
        ui.box({ w: 8, h: 8, radius: 4, fill: dot }),
        ui.col({ gap: 0, grow: 1, shrink: true }, [
          ui.text(profileName(pid), { size: 13, weight: "semibold", truncate: true }),
          statusText ? ui.text(statusText, { size: 11, color: "text-weak", truncate: true }) : null,
        ]),
        account?.plan ? ui.badge({ text: account.plan, variant: "subtle" }) : null,
      ]),

      signInBlock(pid, dir, true),
      pop.error ? alert(pop.error, "danger") : null,

      // Mode
      ui.col({ gap: 6 }, [
        sectionTitle("Mode"),
        ui.segmented({
          items: MODES.map((m) => ({ id: m.id, label: m.label })),
          value: pop.saving?.startsWith("mode:") ? pop.saving.slice(5) : mode,
          w: "full",
          onChange: (e) => {
            if (e.value) selectMode(sid, pid, dir, mode, e.value as Mode)
          },
        }),
        hint(modeMeta.detail),
      ]),

      // OpenCode tools + Fast
      ui.col({ gap: 6 }, [
        ui.row({ gap: 8, align: "center" }, [
          ui.col({ gap: 0, grow: 1, shrink: true }, [
            ui.text("OpenCode tools", { size: 12, weight: "medium" }),
            hint("Subagents, questions, MCP and Code Mode"),
          ]),
          ui.switch({ checked: codeMode, disabled: busy, onChange: (e) => selectCodeMode(sid, pid, dir, Boolean(e.checked)) }),
        ]),
        chat?.resetRequired
          ? note(`This chat's thread has OpenCode tools ${chat.activeCodeMode ? "on" : "off"}. Reset the chat to apply.`)
          : hint("Fixed when the chat's Codex thread starts; a change applies after Reset."),
        ui.row({ gap: 8, align: "center" }, [
          ui.col({ gap: 0, grow: 1, shrink: true }, [
            ui.text("Fast", { size: 12, weight: "medium" }),
            hint("Priority processing; uses your limits faster"),
          ]),
          ui.switch({
            checked: fast,
            disabled: busy,
            onChange: (e) => selectFast(sid, pid, dir, Boolean(e.checked), { mode, codeMode, fast }),
          }),
        ]),
        hint("Reasoning effort is the model variant (low to ultra) in the model picker."),
      ]),

      renderRunning(running, sid, pid, dir),
      usageCard(pid, dir),
      renderSandbox(pid, dir),

      // Actions
      ui.col({ gap: 6 }, [
        ui.button({ text: "Reset chat", icon: "reset", size: "small", variant: "neutral", w: "full", loading: pop.saving === "reset", onPress: () => resetChat(sid, pid, dir) }),
        ui.row({ gap: 6 }, [
          ui.button({
            text: "Add profile",
            icon: "plus",
            size: "small",
            variant: "neutral",
            grow: 1,
            onPress: () => {
              Popover.Close()
              openAddProfile()
            },
          }),
          ui.button({
            text: "Manage",
            icon: "sliders",
            size: "small",
            variant: "neutral",
            grow: 1,
            onPress: () => {
              Popover.Close()
              openManage()
            },
          }),
        ]),
      ]),
    ])
  }

  // -------------------------------------------------------------------------- composer pill
  pill = ctx.AddComposerPill({
    id: "controls",
    order: 1000,
    show(props) {
      const pid = composerProfile()
      if (!pid) {
        // Profiles may not be loaded yet: load them so the pill can match.
        if (profiles === undefined) void loadProfiles(props.directory)
        return null
      }
      const sid = props.sessionId
      const dir = props.directory
      const chatKey = key(sid, pid)
      if (!requested.has(chatKey)) {
        requested.add(chatKey)
        setTimeout(() => {
          void loadChat(sid, pid, dir)
          loadActivity(sid, pid, dir)
          if (!accounts.has(pid)) void refreshAccount(pid, dir)
          if (!usages.has(pid)) void loadUsage(pid, dir)
          if (!defaults) void loadDefaults(dir)
        }, 0)
      }
      // Running subagents: "3 agents · Auto" (live status; the chat only has start/finish lines).
      const runningItems = activities.get(chatKey) ?? []
      const modeLabel = MODE_LABEL[chats.get(chatKey)?.mode ?? defaults?.mode ?? "auto"]
      const label = runningItems.length > 0 ? `${runningLabel(runningItems)} · ${modeLabel}` : modeLabel
      const account = accounts.get(pid)
      const usage = usages.get(pid)
      let tone: Tone | undefined = account?.signInRequired ? "warning" : undefined
      const title = `${profileName(pid)}${account?.signInRequired ? " — Sign in required" : account?.email ? ` — ${account.email}` : ""}`
      const windows = [usage?.primary, usage?.secondary].filter((w): w is UsageWindow => !!w)
      if (!usage?.fetchedAt || !windows.length) return { icon: "brain", label, title, tone }
      const percent = Math.max(...windows.map((w) => w.usedPercent))
      const step = Math.min(100, Math.max(0, Math.round(percent / QUOTA_STEP) * QUOTA_STEP))
      if (percent >= 90) tone = "danger"
      else if (percent >= 75) tone = tone ?? "warning"
      return {
        icon: `quota${step}`,
        label: percent >= 75 ? `${Math.round(percent)}% · ${label}` : label,
        title: `${title}\n${usageLines(usage, System.Now()).join("\n")}`,
        tone,
      }
    },
    renderMenu: (_view, props) => renderControls(props),
  })

  // -------------------------------------------------------------------------- manage dialog
  const manage = {
    refreshing: false,
    savingDefaults: false,
    signInOpen: new Set<string>(),
    directory: undefined as string | undefined,
  }

  async function refreshManage() {
    manage.refreshing = true
    bump()
    try {
      const list = (await loadProfiles(manage.directory, true)) ?? []
      await Promise.all(list.map((p) => refreshAccount(p.id, manage.directory)))
    } finally {
      manage.refreshing = false
      bump()
    }
  }

  function openManage() {
    manage.directory = currentDirectory()
    manage.signInOpen.clear()
    void refreshManage()
    void loadDefaults(manage.directory)
    Dialog.Open("manage")
  }

  async function signOut(p: Profile) {
    if (p.kind === "default") {
      const ok = await Dialog.ConfirmAsync({
        title: "Sign out of the default Codex home?",
        body: "This also signs out the Codex app and CLI that use ~/.codex.",
        confirmLabel: "Sign out",
        destructive: true,
      })
      if (!ok) return
    }
    try {
      await rpc("logout", { profileId: p.id, ...(p.kind === "default" ? { confirmDefault: true } : {}) }, manage.directory)
      // The cached quota belongs to the account that just signed out.
      usages.delete(p.id)
      await refreshAccount(p.id, manage.directory)
    } catch (err) {
      toastError("Couldn't sign out", err)
    }
  }

  async function saveDefaults(patch: Partial<ChatDefaults>) {
    if (manage.savingDefaults) return
    manage.savingDefaults = true
    bump()
    try {
      defaults = await rpc<ChatDefaults>("setChatDefaults", patch, manage.directory)
      // A chat without its own picks follows the defaults: refetch the open chat now, and the
      // others when their pill shows again.
      requested.clear()
      const sid = currentSessionId()
      const pid = composerProfile()
      if (sid && pid) {
        requested.add(key(sid, pid))
        void loadChat(sid, pid, currentDirectory())
      }
    } catch (err) {
      toastError("Couldn't save the settings", err)
    } finally {
      manage.savingDefaults = false
      bump()
    }
  }

  function renderDefaults(): UiNode {
    const d = defaults
    const saving = manage.savingDefaults
    return ui.col({ gap: 8 }, [
      sectionTitle("Settings: defaults for new chats"),
      d
        ? ui.col({ gap: 8 }, [
            ui.row({ gap: 8, align: "center" }, [
              ui.col({ gap: 0, grow: 1, shrink: true }, [
                ui.text("OpenCode tools", { size: 12 }),
                hint("OpenCode's subagents, questions, MCP servers and Code Mode, next to Codex's own tools."),
              ]),
              ui.switch({ checked: d.codeMode, disabled: saving, onChange: (e) => void saveDefaults({ codeMode: Boolean(e.checked) }) }),
            ]),
            hint("A Codex thread keeps the tools it started with; changing this mid-chat applies after Reset."),
            ui.col({ gap: 4 }, [
              ui.text("Mode", { size: 12 }),
              ui.segmented({
                items: MODES.map((m) => ({ id: m.id, label: m.label })),
                value: d.mode,
                w: "full",
                onChange: (e) => {
                  if (e.value) void saveDefaults({ mode: e.value as Mode })
                },
              }),
            ]),
            ui.row({ gap: 8, align: "center" }, [
              ui.col({ gap: 0, grow: 1, shrink: true }, [ui.text("Fast", { size: 12 }), hint("Priority processing for new chats; uses your limits faster.")]),
              ui.switch({ checked: d.fast, disabled: saving, onChange: (e) => void saveDefaults({ fast: Boolean(e.checked) }) }),
            ]),
            ui.row({ gap: 8, align: "center" }, [
              ui.col({ gap: 0, grow: 1, shrink: true }, [
                ui.text("Remember my last choice", { size: 12 }),
                hint("Your latest pick in a chat becomes the default for the next new chat."),
              ]),
              ui.switch({ checked: d.remember, disabled: saving, onChange: (e) => void saveDefaults({ remember: Boolean(e.checked) }) }),
            ]),
            hint("Stored in the plugin's own settings, never in a Codex home."),
          ])
        : ui.row({ gap: 6, align: "center" }, [ui.loader({ size: 14 }), hint("Loading settings...")]),
    ])
  }

  ctx.AddDialog({
    id: "manage",
    title: "Manage Codex Profiles",
    size: "tall",
    render: () => {
      void changed.Version()
      const active = Composer.Model()?.providerId
      const dir = manage.directory
      const rows = (profiles ?? []).map((p) => {
        const account = accounts.get(p.id)
        const login = logins.get(p.id)
        const isActive = active === p.id
        const signedIn = !!account && !account.signInRequired
        if (signedIn) manage.signInOpen.delete(p.id)
        const showSignIn = manage.signInOpen.has(p.id) || LOGIN_ACTIVE.has(login?.phase ?? "idle")
        return ui.col({ key: `p-${p.id}`, gap: 6, pad: 10, radius: 8, fill: "surface-1", border: isActive ? "accent" : "border-weak" }, [
          ui.row({ gap: 6, align: "center", wrap: true }, [
            ui.text(p.name, { size: 13, weight: "semibold", truncate: true, shrink: true }),
            ui.badge({ text: p.id, variant: "neutral", mono: true }),
            p.kind === "default" ? ui.badge({ text: "Default", variant: "subtle" }) : null,
            ui.badge({ text: account ? (account.signInRequired ? "Signed out" : "Signed in") : "...", variant: account ? (account.signInRequired ? "warning" : "success") : "neutral" }),
            account?.plan ? ui.badge({ text: account.plan, variant: "subtle" }) : null,
          ]),
          account?.email ? ui.text(account.email, { size: 11, color: "text-weak", truncate: true }) : null,
          ui.row({ gap: 4, align: "center" }, [
            ui.text(p.codexHome, { size: 11, mono: true, color: "text-weak", truncate: true, shrink: true, grow: 1, help: p.codexHome }),
            ui.button({ icon: "folder", size: "small", variant: "ghost-muted", help: `Reveal folder for ${p.name}`, onPress: () => System.Reveal(p.codexHome) }),
          ]),
          ui.row({ gap: 6, wrap: true }, [
            ui.button({
              text: isActive ? "In use" : "Use",
              size: "small",
              variant: isActive ? "neutral" : "contrast",
              disabled: isActive,
              onPress: () => {
                if (useProfile(p.id)) Toast.Success(`Using ${p.name}`)
                else Toast.Info("Open a chat to pick a profile")
              },
            }),
            signedIn
              ? ui.button({ text: "Sign out", size: "small", variant: "neutral", onPress: () => void signOut(p) })
              : ui.button({
                  text: "Sign in",
                  icon: "lock",
                  size: "small",
                  variant: "neutral",
                  onPress: () => {
                    if (manage.signInOpen.has(p.id)) manage.signInOpen.delete(p.id)
                    else manage.signInOpen.add(p.id)
                    bump()
                  },
                }),
            p.removable
              ? ui.button({ text: "Remove", icon: "outline-trash", size: "small", variant: "danger", onPress: () => openRemove(p) })
              : null,
          ]),
          p.kind === "default" ? hint("Shared with the Codex app and CLI. It can't be removed, and the plugin never writes there.") : null,
          showSignIn ? signInBlock(p.id, dir, false) : null,
        ])
      })
      return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "manage-done" }, [
        ui.dialogHeader({ title: "Manage Codex Profiles", description: "One profile per Codex account, each with its own CODEX_HOME." }),
        profiles ? null : ui.row({ gap: 6, align: "center" }, [ui.loader({ size: 14 }), hint("Loading profiles...")]),
        ...rows,
        ui.divider(),
        renderDefaults(),
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ text: "Refresh", icon: "refresh", size: "small", variant: "neutral", loading: manage.refreshing, onPress: () => void refreshManage() }),
          ui.button({ text: "Add profile", icon: "plus", size: "small", variant: "neutral", onPress: () => openAddProfile() }),
          ui.button({ key: "manage-done", text: "Done", size: "small", variant: "contrast", onPress: () => Dialog.Close() }),
        ]),
      ])
    },
  })

  // -------------------------------------------------------------------------- remove dialog
  const remove = {
    profile: undefined as Profile | undefined,
    deleteHome: false,
    busy: false,
    running: [] as string[],
    attempt: 0,
  }

  function openRemove(p: Profile) {
    remove.profile = p
    remove.deleteHome = false
    remove.busy = false
    remove.running = []
    const attempt = ++remove.attempt
    // Removing stops the profile's Codex, and with it every command it runs: said before and after.
    void rpc<{ commands: string[] }>("runningCommands", { profileId: p.id }, manage.directory ?? currentDirectory()).then(
      (res) => {
        if (attempt !== remove.attempt) return
        remove.running = res.commands
        bump()
      },
      () => {},
    )
    Dialog.Open("remove")
  }

  /** Back to the profile manager (opening a dialog closes the other). */
  const backToManage = () => Dialog.Open("manage")

  async function submitRemove() {
    const p = remove.profile
    if (!p || remove.busy) return
    remove.busy = true
    bump()
    try {
      const res = await rpc<{ profiles: Profile[]; deletedHome: boolean; stoppedCommands?: string[] }>(
        "removeProfile",
        { profileId: p.id, deleteHome: remove.deleteHome },
        manage.directory ?? currentDirectory(),
      )
      profiles = res.profiles
      const stopped = res.stoppedCommands?.length ? `Stopped ${res.stoppedCommands.map((c) => `\`${c}\``).join(", ")}.` : undefined
      const deleted = res.deletedHome ? `Deleted ${p.codexHome}.` : undefined
      Toast.Success(`Removed ${p.name}`, [deleted, stopped].filter(Boolean).join(" ") || undefined)
      backToManage()
    } catch (err) {
      toastError("Couldn't remove the profile", err)
    } finally {
      remove.busy = false
      bump()
    }
  }

  ctx.AddDialog({
    id: "remove",
    title: "Remove profile",
    onDismiss: () => setTimeout(backToManage, 0),
    render: () => {
      void changed.Version()
      const p = remove.profile
      if (!p) return null
      const running = remove.running
      return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "remove-cancel" }, [
        ui.dialogHeader({ title: `Remove ${p.name}?`, description: "The profile disappears from OpenCode. Its chats stay." }),
        ui.row({ gap: 8, align: "center" }, [
          ui.col({ gap: 0, grow: 1, shrink: true }, [
            ui.text("Also delete its Codex home", { size: 12 }),
            ui.text(p.codexHome, { size: 11, mono: true, color: "text-weak", truncate: true, help: p.codexHome }),
          ]),
          ui.switch({
            checked: remove.deleteHome,
            onChange: (e) => {
              remove.deleteHome = Boolean(e.checked)
              bump()
            },
          }),
        ]),
        remove.deleteHome ? note("This deletes the sign-in, history and settings in that folder.") : null,
        running.length
          ? note(
              `Removing it stops ${running.length === 1 ? "the command" : `the ${running.length} commands`} Codex is running: ${running.slice(0, 3).join(", ")}${running.length > 3 ? "…" : ""}.`,
            )
          : null,
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ key: "remove-cancel", text: "Cancel", size: "small", variant: "neutral", onPress: () => backToManage() }),
          ui.button({ text: "Remove", size: "small", variant: "danger", loading: remove.busy, onPress: () => void submitRemove() }),
        ]),
      ])
    },
  })

  // -------------------------------------------------------------------------- add-profile dialog
  const nameEditor = ctx.CreateEditor("")
  const add = {
    suggestion: undefined as (Suggestion & { name: string }) | undefined,
    busy: false,
    created: undefined as Profile | undefined,
    directory: undefined as string | undefined,
    seq: 0,
    timer: undefined as number | undefined,
  }

  const scheduleSuggestion = () => {
    const value = nameEditor.Text()
    const mine = ++add.seq
    if (add.timer !== undefined) clearTimeout(add.timer)
    add.timer = setTimeout(() => {
      add.timer = undefined
      void rpc<Suggestion>("suggestProfile", value.trim() ? { name: value } : {}, add.directory).then(
        (s) => {
          if (mine !== add.seq) return
          add.suggestion = { ...s, name: value }
          bump()
        },
        () => {},
      )
    }, 150)
  }
  nameEditor.Changed.Connect(() => {
    scheduleSuggestion()
    bump()
  })

  /** The suggestion for the name as typed now; a quick Enter can beat the debounce. */
  const freshSuggestion = () => {
    const s = add.suggestion
    return s && s.name === nameEditor.Text() ? s : undefined
  }

  function openAddProfile(initialName?: string) {
    add.directory = currentDirectory()
    add.busy = false
    add.created = undefined
    add.suggestion = undefined
    nameEditor.SetText(initialName ?? "")
    scheduleSuggestion()
    Dialog.Open("add-profile")
    setTimeout(() => nameEditor.Focus(), 50)
  }

  async function submitAddProfile() {
    const s = freshSuggestion()
    if (add.busy || add.created || s?.error) return
    add.busy = true
    bump()
    try {
      // Without a fresh suggestion the server derives (and checks) the id from the name itself.
      const trimmed = nameEditor.Text().trim()
      const profile = await rpc<Profile>("addProfile", { ...(trimmed ? { name: trimmed } : {}), ...(s ? { id: s.id } : {}) }, add.directory)
      await loadProfiles(add.directory, true)
      add.created = profile
      void refreshAccount(profile.id, add.directory)
    } catch (err) {
      toastError("Couldn't add the profile", err)
    } finally {
      add.busy = false
      bump()
    }
  }

  ctx.AddDialog({
    id: "add-profile",
    title: "Add Codex Profile",
    render: () => {
      void changed.Version()
      void nameEditor.Version()
      const created = add.created
      if (created) {
        return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "add-done" }, [
          ui.dialogHeader({ title: "Add Codex Profile", description: "A separate Codex account with its own CODEX_HOME." }),
          hint(`${created.name} is ready. Sign in to use it:`),
          signInBlock(created.id, add.directory, false),
          ui.row({ gap: 8, justify: "end" }, [
            ui.button({
              text: "Use in this chat",
              size: "small",
              variant: "neutral",
              onPress: () => {
                if (useProfile(created.id)) Toast.Success(`Using ${created.name}`)
                else Toast.Info("Open a chat to pick a profile")
              },
            }),
            ui.button({ key: "add-done", text: "Done", size: "small", variant: "contrast", onPress: () => Dialog.Close() }),
          ]),
        ])
      }
      const s = add.suggestion
      const fresh = freshSuggestion()
      return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "add-name" }, [
        ui.dialogHeader({ title: "Add Codex Profile", description: "A separate Codex account with its own CODEX_HOME." }),
        ui.col({ gap: 4 }, [
          ui.text("Name", { size: 12, weight: "medium" }),
          ui.field({
            key: "add-name",
            editor: nameEditor,
            placeholder: "e.g. Work (leave empty for Codex 1, 2, ...)",
            disabled: add.busy,
            invalid: Boolean(fresh?.error),
            onSubmit: () => void submitAddProfile(),
          }),
        ]),
        s
          ? ui.col({ gap: 2 }, [
              ui.row({ gap: 6, align: "center" }, [hint("ID"), ui.text(s.id, { size: 11, mono: true, color: "text-weak" })]),
              ui.row({ gap: 6, align: "center" }, [
                hint("Folder"),
                ui.text(s.codexHome, { size: 11, mono: true, color: "text-weak", truncate: true, shrink: true, help: s.codexHome }),
              ]),
            ])
          : null,
        s?.error ? alert(s.error, "danger") : null,
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ text: "Cancel", size: "small", variant: "neutral", onPress: () => Dialog.Close() }),
          ui.button({
            text: "Add",
            size: "small",
            variant: "contrast",
            loading: add.busy,
            disabled: Boolean(fresh?.error),
            onPress: () => void submitAddProfile(),
          }),
        ]),
      ])
    },
  })

  // -------------------------------------------------------------------------- commands
  const withSession = async (title: string, fn: (sid: string, pid: string, dir?: string) => Promise<void>) => {
    const sid = currentSessionId()
    if (!sid) return void Toast.Info("Open a chat first")
    const dir = currentDirectory()
    const pid = await resolveProfile(dir)
    if (!pid) return
    try {
      await fn(sid, pid, dir)
    } catch (err) {
      toastError(title, err)
    }
  }

  ctx.AddCommand({
    id: "add-profile",
    title: "Codex Multiuser: Add Profile",
    description: "Add and sign in to another Codex account",
    keywords: "codex profile account login add",
    section: "model",
    slash: { name: "codex-add-profile", arguments: true },
    run: (input) => openAddProfile(typeof input === "string" && input.trim() ? input.trim() : undefined),
  })

  ctx.AddCommand({
    id: "profiles",
    title: "Codex Multiuser: Manage Profiles",
    description: "Switch, sign in, remove profiles and set chat defaults",
    keywords: "codex profiles accounts manage settings",
    section: "model",
    slash: { name: "codex-profiles" },
    run: () => openManage(),
  })

  ctx.AddCommand({
    id: "reset",
    title: "Codex Multiuser: Reset Chat",
    description: "Start a new Codex thread for this chat",
    section: "session",
    slash: { name: "codex-reset" },
    run: () =>
      withSession("Couldn't reset the chat", async (sid, pid, dir) => {
        await rpc("resetSession", { profileId: pid, sessionID: sid }, dir)
        await loadChat(sid, pid, dir)
        Toast.Success(`${profileName(pid)}: chat reset`)
      }),
  })

  ctx.AddCommand({
    id: "usage",
    title: "Codex Multiuser: Show Rate Limits",
    section: "session",
    slash: { name: "codex-usage" },
    run: async () => {
      const dir = currentDirectory()
      const pid = await resolveProfile(dir)
      if (!pid) return
      const u = await loadUsage(pid, dir, true)
      if (!u) return
      const lines = usageLines(u, System.Now())
      Toast.Show({
        title: `${profileName(pid)}: rate limits`,
        description: u.error ?? (lines.length ? lines.join("\n") : "No rate-limit data from Codex yet."),
        variant: u.error ? "error" : "default",
        duration: 10_000,
      })
    },
  })

  ctx.AddCommand({
    id: "compact",
    title: "Codex Multiuser: Compact Thread",
    description: "Ask Codex to compact this chat's thread",
    section: "session",
    slash: { name: "codex-compact" },
    run: () =>
      withSession("Couldn't compact the thread", async (sid, pid, dir) => {
        const toast = Toast.Show({ title: "Compacting the Codex thread...", variant: "loading", persistent: true })
        try {
          await rpc("compactSession", { profileId: pid, sessionID: sid }, dir)
          Toast.Success("Codex thread compacted")
        } finally {
          toast.Dismiss()
        }
      }),
  })

  // The model picker / composer can switch to a Codex profile at any time: redraw the pill.
  Models.Changed.Connect(() => bump())
  Sessions.RoutedChanged.Connect(() => bump())
  void loadProfiles(currentDirectory())
  void loadDefaults(currentDirectory())

  ctx.Disposing.Connect(() => {
    disposed = true
    if (clockTimer !== undefined) clearInterval(clockTimer)
    if (add.timer !== undefined) clearTimeout(add.timer)
    for (const timer of loginPolls.values()) clearInterval(timer)
    loginPolls.clear()
  })
})
