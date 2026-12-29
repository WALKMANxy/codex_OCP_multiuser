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

/** When a chat's first live-status request failed (plugins still loading): how soon it is tried again. */
const ACTIVITY_RETRY_MS = [1_500, 5_000, 15_000]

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
  // Built by hand ("Sun 01:56"): OpenCode's GUI sandbox can answer toLocaleString with an ISO string.
  const when = new Date(resetsAt * 1000)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `resets ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][when.getDay()]} ${pad(when.getHours())}:${pad(when.getMinutes())}`
}

interface RefreshedModels {
  readonly profileId: string
  readonly name: string
  /** False when there was no model list: the kept one stays. */
  readonly updated: boolean
  readonly modelCount: number
}

/** One line per profile: its model count, or that it gave no list (the kept one stays). */
function fmtModelsToastBody(profiles: readonly RefreshedModels[]): string {
  return profiles.map((p) => (p.updated ? `${p.name}: ${p.modelCount} models` : `${p.name}: no answer, list unchanged`)).join("\n") || "No Codex profiles configured."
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
  const loadActivity = (sid: string, pid: string, directory?: string, attempt = 0) => {
    if (!sid || !pid) return
    const k = key(sid, pid)
    const gen = bumpActivity(k)
    void rpc<{ items: Activity[] }>("getActivity", { profileId: pid, sessionID: sid }, directory).then(
      ({ items }) => {
        if (activityGen.get(k) !== gen) return
        activities.set(k, items)
        bump()
      },
      () => {
        const delay = ACTIVITY_RETRY_MS[attempt]
        if (delay !== undefined && !activities.has(k)) setTimeout(() => {
          if (!activities.has(k) && activityGen.get(k) === gen) loadActivity(sid, pid, directory, attempt + 1)
        }, delay)
      },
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

  // Answers and pushes can arrive out of order: an older snapshot never replaces a newer one.
  // (An answer without a snapshot, such as an error, always shows.)
  const setUsage = (pid: string, u: Usage) => {
    const prev = usages.get(pid)
    if (prev && u.fetchedAt > 0 && u.fetchedAt < prev.fetchedAt) return
    usages.set(pid, u)
  }

  const loadUsage = async (pid: string, directory?: string, force = false): Promise<Usage | undefined> => {
    usageLoading.add(pid)
    bump()
    try {
      const u = await rpc<Usage>("getUsage", { profileId: pid, force }, directory)
      setUsage(pid, u)
      return usages.get(pid)
    } catch (err) {
      if (force) toastError("Couldn't read the rate limits", err)
      return undefined
    } finally {
      usageLoading.delete(pid)
      bump()
    }
  }

  /** Counts a chat's settings requests and changes: an answer from before a newer one is ignored. */
  const chatGen = new Map<string, number>()
  const bumpChat = (k: string) => {
    const next = (chatGen.get(k) ?? 0) + 1
    chatGen.set(k, next)
    return next
  }
  const setChat = (sid: string, pid: string, state: ChatState) => {
    bumpChat(key(sid, pid))
    chats.set(key(sid, pid), state)
  }
  const loadChat = (sid: string, pid: string, directory?: string, attempt = 0): Promise<void> => {
    const k = key(sid, pid)
    const gen = bumpChat(k)
    return rpc<ChatState>("chatState", { profileId: pid, sessionID: sid }, directory).then(
      (s) => {
        if (chatGen.get(k) !== gen) return
        chats.set(k, s)
        bump()
      },
      () => {
        const delay = ACTIVITY_RETRY_MS[attempt]
        if (delay !== undefined && !chats.has(k)) setTimeout(() => {
          if (!chats.has(k) && chatGen.get(k) === gen) void loadChat(sid, pid, directory, attempt + 1)
        }, delay)
      },
    )
  }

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
          setUsage(data.profileId, data as Usage)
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

  // -------------------------------------------------------------------------- shared look
  // The legacy GUI's CSS (`.cxm-*` in src/gui.tsx), as Psychoscript props: cards on `bg-base` with a
  // hairline border, 11.5px uppercase section titles, 12px muted hints, small round grey chips.
  const sectionTitle = (text: string, props: UiTextProps = {}) =>
    ui.text(text.toUpperCase(), { size: 11.5, weight: 530, color: "text-weak", tracking: 0.3, noWrap: true, ...props })
  const hint = (text: string) => ui.text(text, { size: 12, color: "text-weak", wrap: true })
  const note = (text: string) => ui.text(text, { size: 12, color: "status-warning", wrap: true })
  const plainRow = (text: string) =>
    ui.row({ gap: 8, align: "center" }, [ui.loader({ size: 14 }), ui.text(text, { size: 12, grow: 1, shrink: true, wrap: true })])
  const card = (children: (UiNode | null)[]) =>
    ui.col({ gap: 8, px: 9, py: 8, radius: 7, fill: "bg-base", border: "border-weak", borderWidth: 0.5 }, children)
  const chip = (text: string, mono = false) =>
    ui.box({ px: 6, radius: 9, fill: "surface-2" }, [ui.text(text, { size: 11, lineHeight: 18, color: "text-weak", mono, noWrap: true })])
  /** The legacy `.cxm-alert`: a tinted box with text in the tone's color (column form for the sandbox box). */
  const alertBox = (tone: "danger" | "warning", children: (UiNode | null)[]) =>
    ui.col(
      { gap: 6, px: 8, py: 6, radius: 6, fill: tone === "danger" ? "status-danger-bg" : "status-warning-bg", role: tone === "danger" ? "alert" : undefined },
      children,
    )
  const alertText = (text: string, tone: "danger" | "warning") =>
    ui.text(text, { size: 12, wrap: true, color: tone === "danger" ? "status-danger" : "status-warning" })
  const alert = (text: string, tone: "danger" | "warning") => alertBox(tone, [alertText(text, tone)])
  /** The legacy `.cxm-actions`: a wrapping row whose buttons share the width. */
  const actions = (children: (UiNode | null)[]) => ui.row({ gap: 6, wrap: true, align: "center" }, children)
  const fieldLabel = (text: string) => ui.text(text, { size: 12, weight: "medium" })
  // The legacy 2x2 mode grid: the picked mode has a stronger border and fill and a check.
  const modeGrid = (active: Mode, saving: string | null, disabled: boolean, onPick: (m: Mode) => void) =>
    ui.col(
      { gap: 4, cols: 2, role: "group" },
      MODES.map((m) => {
        const selected = active === m.id
        return ui.row(
          {
            key: `mode-${m.id}`,
            gap: 6,
            px: 8,
            py: 5,
            radius: 6,
            align: "center",
            justify: "between",
            fill: selected ? "surface-2" : "bg-base",
            border: selected ? "border-strong" : "border-weak",
            borderWidth: 0.5,
            hover: selected || disabled ? undefined : "surface-hover",
            cursor: disabled ? "default" : "pointer",
            role: "button",
            label: m.label,
            help: m.detail,
            disabled,
            opacity: disabled ? 0.6 : 1,
            onPress: () => onPick(m.id),
          },
          [
            ui.text(m.label, { size: 13, color: selected ? "text-strong" : "text-base" }),
            saving === `mode:${m.id}` ? ui.loader({ size: 12 }) : selected ? ui.icon("check-small", { size: 14 }) : null,
          ],
        )
      }),
    )
  // The legacy Switch: a small label on the left, its description in full next to it, the toggle on the right.
  const switchRow = (label: string, description: string, checked: boolean, disabled: boolean, onChange: (v: boolean) => void) =>
    ui.row({ gap: 12, align: "center" }, [
      ui.text(label, { size: 11.5, lineHeight: 15, color: "text-weak", w: 90, wrap: true }),
      ui.text(description, { size: 13, weight: 540, lineHeight: 18, color: "text-strong", wrap: true, grow: 1, shrink: true }),
      ui.switch({ checked, disabled, label, onChange: (e) => onChange(Boolean(e.checked)) }),
    ])
  /** The legacy `.cxm-link`: a bare icon + text button (the rate limits' Refresh). */
  const linkButton = (text: string, icon: IconName, loading: boolean, onPress: () => void) =>
    ui.row(
      { gap: 4, align: "center", cursor: loading ? "default" : "pointer", role: "button", label: text, disabled: loading, onPress },
      [loading ? ui.loader({ size: 12 }) : ui.icon(icon, { size: 12, color: "text-weak" }), ui.text(text, { size: 12, color: "text-weak" })],
    )

  // -------------------------------------------------------------------------- sign-in block
  // The API-key field is inline, per profile, as the legacy SignInBlock's.
  const apiKeyOpen = new Set<string>()
  const apiKeyEditors = new Map<string, Editor>()
  const apiKeyEditor = (pid: string): Editor => {
    let ed = apiKeyEditors.get(pid)
    if (!ed) {
      ed = ctx.CreateEditor("")
      ed.Changed.Connect(() => bump())
      apiKeyEditors.set(pid, ed)
    }
    return ed
  }
  const toggleApiKey = (pid: string) => {
    if (apiKeyOpen.has(pid)) apiKeyOpen.delete(pid)
    else {
      apiKeyOpen.add(pid)
      setTimeout(() => apiKeyEditor(pid).Focus(), 50)
    }
    bump()
  }
  const submitApiKey = async (pid: string, directory?: string) => {
    const ed = apiKeyEditor(pid)
    const apiKey = ed.Text()
    if (!apiKey.trim()) return
    ed.SetText("")
    apiKeyOpen.delete(pid)
    bump()
    await startLogin(pid, "apiKey", directory, apiKey)
  }

  /** The legacy SignInBlock: sign-in methods, or the running sign-in (device code, link, cancel). `compact` hides it while signed in. */
  function signInBlock(pid: string, directory: string | undefined, compact: boolean): UiNode | null {
    const login = logins.get(pid)
    const account = accounts.get(pid)
    const active = LOGIN_ACTIVE.has(login?.phase ?? "idle")
    if (!active && !account?.signInRequired && compact) return null
    if (active) {
      const url = login?.url
      return card([
        ui.row({ gap: 8, align: "center", justify: "between" }, [
          ui.text(
            login?.phase === "verifying" ? "Verifying..." : login?.userCode ? "Enter this code in the browser" : "Finish signing in in your browser",
            { size: 12, color: "text-strong", grow: 1, shrink: true, wrap: true },
          ),
          ui.loader({ size: 14 }),
        ]),
        login?.userCode ? ui.text(login.userCode, { size: 16, weight: 600, tracking: 2, mono: true, selectable: true }) : null,
        actions([
          url ? ui.button({ text: "Open link", icon: "link", size: "small", variant: "neutral", grow: 1, onPress: () => System.OpenExternal(url) }) : null,
          url ? ui.button({ text: "Copy link", size: "small", variant: "neutral", grow: 1, onPress: () => System.CopyText(url) }) : null,
          ui.button({ text: "Cancel", size: "small", variant: "neutral", grow: 1, onPress: () => void cancelLogin(pid, directory) }),
        ]),
      ])
    }
    const keyOpen = apiKeyOpen.has(pid)
    const ed = apiKeyEditor(pid)
    return card([
      account?.signInRequired ? hint("This profile isn't signed in.") : null,
      ui.row({ gap: 4, align: "center" }, [
        ui.button({ text: "Browser", icon: "lock", size: "small", variant: "contrast", onPress: () => void startLogin(pid, "chatgpt", directory) }),
        ui.button({ text: "Device code", size: "small", variant: "neutral", onPress: () => void startLogin(pid, "chatgptDeviceCode", directory) }),
        ui.button({ text: "API key", size: "small", variant: "neutral", onPress: () => toggleApiKey(pid) }),
      ]),
      keyOpen
        ? ui.col({ gap: 4 }, [
            fieldLabel("OpenAI API key"),
            ui.field({
              key: `apikey-${pid}`,
              editor: ed,
              label: "OpenAI API key",
              placeholder: "sk-...",
              secure: true,
              onSubmit: () => void submitApiKey(pid, directory),
            }),
          ])
        : null,
      keyOpen
        ? ui.button({ text: "Save key", size: "small", variant: "contrast", w: "full", disabled: !ed.Text().trim(), onPress: () => void submitApiKey(pid, directory) })
        : null,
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
      return ui.col({ key: `win-${id}`, gap: 6 }, [
        // Label and percent on the left, the reset on the right; the reset wraps below when it doesn't fit.
        ui.row({ gap: 8, align: "end", justify: "between", wrap: true }, [
          ui.row({ gap: 4, align: "end", shrink: true }, [
            ui.text(windowLabel(w, fallback), { size: 12, wrap: true, shrink: true }),
            ui.text(`${used}% used`, { size: 12, color: "text-strong", tabular: true, noWrap: true }),
          ]),
          reset ? ui.text(reset, { size: 12, color: "text-weak", noWrap: true }) : null,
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
      ui.row({ gap: 8, align: "center", justify: "between" }, [
        sectionTitle("Rate limits"),
        linkButton("Refresh", "refresh", loading, () => void loadUsage(pid, directory, true)),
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
      setChat(sid, pid, await rpc<ChatState>("setMode", { profileId: pid, sessionID: sid, mode: m }, dir))
    })
  }
  const selectFast = (sid: string, pid: string, dir: string, v: boolean, fallback: ChatState) =>
    void runPop("fast", dir, async () => {
      const res = await rpc<{ fast: boolean }>("setFast", { profileId: pid, sessionID: sid, fast: v }, dir)
      setChat(sid, pid, { ...(chats.get(key(sid, pid)) ?? fallback), fast: res.fast })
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
    const itemText = (text: string, help?: string) => ui.text(text, { size: 11.5, mono: true, color: "text-weak", truncate: true, pl: 22, help })
    return ui.col({ gap: 6 }, [
      // The legacy folding header: "▸ Running now" and the count, both as section titles.
      ui.row(
        {
          gap: 8,
          align: "center",
          justify: "between",
          cursor: "pointer",
          role: "button",
          label: "Running now",
          hoverGroup: true,
          onPress: () => {
            pop.runningOpen = !pop.runningOpen
            bump()
          },
        },
        [
          sectionTitle(`${pop.runningOpen ? "▾" : "▸"} Running now`, { hoverGroupColor: "text-base" }),
          sectionTitle(runningLabel(items)),
        ],
      ),
      ...(pop.runningOpen
        ? items.map((item) =>
            ui.col({ key: `act-${item.id}`, gap: 2, minW: 0 }, [
              ui.row({ gap: 6, align: "center", minW: 0 }, [
                ui.loader({ size: 12 }),
                ui.text(item.agent ? `${item.agent}: ${item.label}` : item.label, {
                  size: 12,
                  truncate: true,
                  grow: 1,
                  shrink: true,
                  help: item.description ?? item.label,
                }),
                ui.text(`${formatElapsed(now - item.startedAt)}${item.tools > 0 ? ` · ${item.tools} ${item.tools === 1 ? "tool" : "tools"}` : ""}`, {
                  size: 11.5,
                  color: "text-weak",
                  tabular: true,
                  noWrap: true,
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
              item.lastAction ? itemText(item.lastAction, item.lastAction) : null,
              item.quietSince ? itemText(`No output for ${formatElapsed(now - item.quietSince)}`) : null,
            ]),
          )
        : []),
    ])
  }

  function renderSandbox(pid: string, dir: string): UiNode | null {
    const sandbox = sandboxes.get(pid)
    if (sandbox !== "notConfigured" && sandbox !== "updateRequired") return null
    return alertBox("warning", [
      alertText(
        `${sandbox === "updateRequired" ? "The Windows sandbox needs an update." : "The Windows sandbox isn't set up yet."} Until then, Auto works like Ask and every command that isn't known to be safe asks first.`,
        "warning",
      ),
      pop.sandboxSetup
        ? alertText(
            pop.sandboxSetup === "elevated" ? "Setting up... approve the administrator prompt if Windows shows one." : "Setting up without administrator rights...",
            "warning",
          )
        : null,
      pop.sandboxFailed && !pop.sandboxSetup
        ? alertText("Setup didn't finish. You can retry, or set up a sandbox that doesn't need administrator rights.", "warning")
        : null,
      actions([
        ui.button({
          text: pop.sandboxFailed ? "Retry" : "Set up",
          size: "small",
          variant: "neutral",
          grow: 1,
          loading: pop.sandboxSetup === "elevated",
          disabled: pop.sandboxSetup !== null,
          onPress: () => void setupSandbox(pid, dir, "elevated"),
        }),
        pop.sandboxFailed || pop.sandboxSetup === "unelevated"
          ? ui.button({
              text: "Without admin",
              size: "small",
              variant: "neutral",
              grow: 1,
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

    // The legacy popover reloaded chat state, activity, account, usage and sandbox each time it
    // opened: do it on a new target, and on a reopen (no render for a few seconds).
    const target = key(sid, pid)
    const now = System.Now()
    const reopened = now - pop.lastRenderAt > 2_500
    pop.lastRenderAt = now
    if (pop.lastKey !== target || reopened) {
      if (pop.lastKey !== target) {
        pop.error = null
        pop.sandboxFailed = false
        pop.runningOpen = false
      }
      pop.lastKey = target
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

    const modeMeta = MODES.find((m) => m.id === mode)

    return ui.col({ key: "cxm-panel", gap: 10, pt: 2, px: 4, pb: 4, w: "full" }, [
      // Status: the state dot, the profile name and its status; the plan chip on the right. The folder on hover.
      ui.row(
        {
          gap: 8,
          px: 9,
          py: 7,
          radius: 7,
          align: "center",
          justify: "between",
          fill: "bg-base",
          border: "border-weak",
          borderWidth: 0.5,
          help: info?.codexHome,
        },
        [
          ui.row({ gap: 7, align: "center", shrink: true, minW: 0 }, [
            ui.box({ w: 7, h: 7, radius: 4, fill: dot }),
            ui.text(profileName(pid), { size: 13, weight: 530, color: "text-strong", noWrap: true, truncate: true, shrink: true }),
            statusText ? ui.text(statusText, { size: 12, weight: 530, color: "text-weak", noWrap: true, truncate: true, shrink: true }) : null,
          ]),
          account?.plan ? chip(account.plan) : null,
        ],
      ),

      signInBlock(pid, dir, true),
      pop.error ? alert(pop.error, "danger") : null,

      // Mode
      ui.col({ gap: 6 }, [
        sectionTitle("Mode"),
        modeGrid(mode, pop.saving, busy, (m) => selectMode(sid, pid, dir, mode, m)),
        modeMeta ? hint(modeMeta.detail) : null,
      ]),

      // Fast (OpenCode tools lives in Manage > Settings only; the note stays when the thread differs).
      ui.col({ gap: 6 }, [
        chat?.resetRequired ? note(`This chat's thread has OpenCode tools ${chat.activeCodeMode ? "on" : "off"}. Reset the chat to apply.`) : null,
        switchRow("Fast", "Priority processing; uses your limits faster", fast, busy, (v) => selectFast(sid, pid, dir, v, { mode, codeMode, fast })),
        hint("Reasoning effort is the model variant (low to ultra) in the model picker."),
      ]),

      renderRunning(running, sid, pid, dir),
      usageCard(pid, dir),
      renderSandbox(pid, dir),

      // Actions
      actions([
        ui.button({ text: "Reset chat", icon: "reset", size: "small", variant: "neutral", grow: 1, loading: pop.saving === "reset", onPress: () => resetChat(sid, pid, dir) }),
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
    usageOpen: new Set<string>(),
    directory: undefined as string | undefined,
  }

  // A card's "Check usage": the cached figures first, then a live fetch when there are none.
  async function openProfileUsage(pid: string) {
    const dir = manage.directory
    const cached = usages.get(pid) ?? (await loadUsage(pid, dir, false))
    if (!cached || (!cached.error && !cached.fetchedAt)) await loadUsage(pid, dir, true)
  }

  function renderUsageToggle(p: Profile): UiNode {
    const open = manage.usageOpen.has(p.id)
    return ui.col({ gap: 6 }, [
      ui.row(
        {
          gap: 8,
          align: "center",
          cursor: "pointer",
          role: "button",
          label: `Check usage for ${p.name}`,
          hoverGroup: true,
          onPress: () => {
            if (open) manage.usageOpen.delete(p.id)
            else {
              manage.usageOpen.add(p.id)
              void openProfileUsage(p.id)
            }
            bump()
          },
        },
        [ui.text(`${open ? "▾" : "▸"} Check usage`, { size: 11, weight: 530, color: "text-weaker", hoverGroupColor: "text-weak" })],
      ),
      open ? usageCard(p.id, manage.directory) : null,
    ])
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

  let refreshingModels = false
  /** Asks every profile for its models now, whatever the age of the kept lists. */
  async function refreshModels() {
    if (refreshingModels) return
    refreshingModels = true
    bump()
    const loading = Toast.Show({ title: "Refreshing Codex models...", variant: "loading", persistent: true })
    try {
      const { profiles: done } = await rpc<{ profiles: RefreshedModels[] }>("refreshModels", {}, currentDirectory())
      const failed = done.some((p) => !p.updated)
      Toast.Show({ title: failed ? "Some Codex models weren't refreshed" : "Codex models refreshed", description: fmtModelsToastBody(done), variant: "default", duration: 10 })
    } catch (err) {
      Toast.Show({ title: "Couldn't refresh the models", description: fmtErr(err), variant: "error" })
    } finally {
      loading.Dismiss()
      refreshingModels = false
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

  /** Back to the profile manager (opening a dialog closes the other). */
  const backToManage = () => Dialog.Open("manage")

  async function signOut(p: Profile) {
    try {
      await rpc("logout", { profileId: p.id, ...(p.kind === "default" ? { confirmDefault: true } : {}) }, manage.directory)
      // The cached quota belongs to the account that just signed out.
      usages.delete(p.id)
      bump()
      await refreshAccount(p.id, manage.directory)
    } catch (err) {
      toastError("Couldn't sign out", err)
    }
  }
  // The default home asks first (it also signs out the Codex app and CLI).
  const requestSignOut = (p: Profile) => {
    if (p.kind !== "default") return void signOut(p)
    signoutConfirm.profile = p
    Dialog.Open("signout-default")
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
    if (!d) return ui.col({ gap: 6 }, [sectionTitle("Settings: defaults for new chats"), plainRow("Loading settings...")])
    return ui.col({ gap: 6 }, [
      sectionTitle("Settings: defaults for new chats"),
      switchRow(
        "OpenCode tools",
        "OpenCode's subagents, questions, MCP servers and Code Mode, next to Codex's own tools.",
        d.codeMode,
        saving,
        (v) => void saveDefaults({ codeMode: v }),
      ),
      hint("A Codex thread keeps the tools it started with; changing this mid-chat applies after Reset."),
      sectionTitle("Mode"),
      modeGrid(d.mode, null, saving, (m) => void saveDefaults({ mode: m })),
      switchRow("Fast", "Priority processing for new chats; uses your limits faster.", d.fast, saving, (v) => void saveDefaults({ fast: v })),
      switchRow(
        "Remember my last choice",
        "Your latest pick in a chat becomes the default for the next new chat.",
        d.remember,
        saving,
        (v) => void saveDefaults({ remember: v }),
      ),
      hint("Stored in the plugin's own settings, never in a Codex home."),
    ])
  }

  function renderProfileCard(p: Profile, active: string | undefined): UiNode {
    const dir = manage.directory
    const account = accounts.get(p.id)
    const login = logins.get(p.id)
    const isActive = active === p.id
    const signedIn = !!account && !account.signInRequired
    // The card's sign-in closes once the account is signed in.
    if (signedIn) manage.signInOpen.delete(p.id)
    const showSignIn = manage.signInOpen.has(p.id) || LOGIN_ACTIVE.has(login?.phase ?? "idle")
    return ui.col({ key: `p-${p.id}`, gap: 6, px: 12, py: 10, radius: 8, border: isActive ? "border-strong" : "border-weak", borderWidth: 0.5 }, [
      ui.row({ gap: 10, align: "start", justify: "between", wrap: true }, [
        ui.col({ gap: 6, grow: 1, shrink: true, minW: 0 }, [
          ui.row({ gap: 6, align: "center", wrap: true }, [
            ui.text(p.name, { size: 13, weight: 530, color: "text-strong", noWrap: true, truncate: true, shrink: true }),
            chip(p.id, true),
            p.kind === "default" ? chip("Default") : null,
            chip(account ? (account.signInRequired ? "Signed out" : "Signed in") : "..."),
            account?.plan ? chip(account.plan) : null,
          ]),
          account?.email ? hint(account.email) : null,
          ui.row({ gap: 6, align: "center", minW: 0 }, [
            ui.text(p.codexHome, { size: 12, color: "text-weak", noWrap: true, truncate: true, shrink: true, help: p.codexHome }),
            ui.iconButton({ icon: "folder", size: "small", variant: "ghost-muted", label: `Reveal folder for ${p.name}`, onPress: () => System.Reveal(p.codexHome) }),
          ]),
        ]),
        actions([
          ui.button({
            text: isActive ? "In use" : "Use",
            size: "small",
            variant: isActive ? "neutral" : "contrast",
            grow: 1,
            disabled: isActive || !currentSessionId(),
            onPress: () => {
              if (!useProfile(p.id)) Toast.Info("Open a chat to pick a profile")
            },
          }),
          signedIn
            ? ui.button({ text: "Sign out", size: "small", variant: "neutral", grow: 1, onPress: () => requestSignOut(p) })
            : ui.button({
                text: "Sign in",
                icon: "lock",
                size: "small",
                variant: "neutral",
                grow: 1,
                onPress: () => {
                  if (manage.signInOpen.has(p.id)) manage.signInOpen.delete(p.id)
                  else manage.signInOpen.add(p.id)
                  bump()
                },
              }),
          p.removable ? ui.button({ text: "Remove", icon: "outline-trash", size: "small", variant: "danger", grow: 1, onPress: () => openRemove(p) }) : null,
        ]),
      ]),
      p.kind === "default" ? hint("Shared with the Codex app and CLI. It can't be removed, and the plugin never writes there.") : null,
      showSignIn ? signInBlock(p.id, dir, false) : null,
      renderUsageToggle(p),
    ])
  }

  ctx.AddDialog({
    id: "manage",
    title: "Manage Codex Profiles",
    size: "large",
    render: () => {
      void changed.Version()
      const active = Composer.Model()?.providerId
      return ui.frame({ direction: "col", gap: 12, pad: 16, h: "full", focusReturn: "manage-done" }, [
        ui.dialogHeader({ title: "Manage Codex Profiles", description: "One profile per Codex account, each with its own CODEX_HOME." }),
        ui.col({ gap: 14, grow: 1, shrink: true, minH: 0, scrollY: true }, [
          ...(profiles ? profiles.map((p) => renderProfileCard(p, active)) : [plainRow("Loading profiles...")]),
          renderDefaults(),
        ]),
        ui.row({ gap: 8, align: "center", justify: "end" }, [
          ui.button({ text: "Refresh", icon: "refresh", variant: "neutral", loading: manage.refreshing, onPress: () => void refreshManage() }),
          ui.button({ text: "Refresh models", icon: "refresh", variant: "neutral", loading: refreshingModels, onPress: () => void refreshModels() }),
          ui.button({ text: "Add profile", icon: "plus", variant: "neutral", onPress: () => openAddProfile() }),
          ui.button({ key: "manage-done", text: "Done", variant: "contrast", onPress: () => Dialog.Close() }),
        ]),
      ])
    },
  })

  // -------------------------------------------------------------------------- sign-out confirmation
  // The legacy `dialogs.confirm` for the default home; it returns to the profile manager.
  const signoutConfirm = { profile: undefined as Profile | undefined }
  const closeSignoutConfirm = (confirmed: boolean) => {
    const p = signoutConfirm.profile
    signoutConfirm.profile = undefined
    backToManage()
    if (confirmed && p) void signOut(p)
  }

  ctx.AddDialog({
    id: "signout-default",
    title: "Sign out of the default Codex home?",
    size: "small",
    onDismiss: () => {
      if (signoutConfirm.profile) setTimeout(() => closeSignoutConfirm(false), 0)
    },
    render: () => {
      if (!signoutConfirm.profile) return null
      return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "signout-cancel" }, [
        ui.dialogHeader({ title: "Sign out of the default Codex home?", description: "This also signs out the Codex app and CLI that use ~/.codex." }),
        ui.row({ gap: 8, align: "center", justify: "end" }, [
          ui.button({ key: "signout-cancel", text: "Cancel", variant: "neutral", autofocus: true, onPress: () => closeSignoutConfirm(false) }),
          ui.button({ text: "Sign out", variant: "danger", onPress: () => closeSignoutConfirm(true) }),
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
        ui.col({ gap: 14 }, [
          switchRow("Also delete its Codex home", p.codexHome, remove.deleteHome, false, (v) => {
            remove.deleteHome = v
            bump()
          }),
          remove.deleteHome ? note("This deletes the sign-in, history and settings in that folder.") : null,
          running.length
            ? ui.text(
                `Removing it stops what Codex is running: ${running.slice(0, 3).join(", ")}${running.length > 3 ? "…" : ""}.`,
                { size: 12, color: "status-warning", wrap: true, role: "status" },
              )
            : null,
        ]),
        ui.row({ gap: 8, align: "center", justify: "end" }, [
          ui.button({ key: "remove-cancel", text: "Cancel", variant: "neutral", onPress: () => backToManage() }),
          ui.button({ text: "Remove", variant: "danger", loading: remove.busy, onPress: () => void submitRemove() }),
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
      const header = ui.dialogHeader({ title: "Add Codex Profile", description: "A separate Codex account with its own CODEX_HOME." })
      const created = add.created
      if (created) {
        return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "add-done" }, [
          header,
          ui.col({ gap: 14 }, [hint(`${created.name} is ready. Sign in to use it:`), signInBlock(created.id, add.directory, false)]),
          ui.row({ gap: 8, align: "center", justify: "end" }, [
            ui.button({ text: "Use in this chat", variant: "neutral", disabled: !currentSessionId(), onPress: () => void useProfile(created.id) }),
            ui.button({ key: "add-done", text: "Done", variant: "contrast", onPress: () => Dialog.Close() }),
          ]),
        ])
      }
      const s = add.suggestion
      const fresh = freshSuggestion()
      const mono = (text: string) => ui.text(text, { size: 12, mono: true, color: "text-weak", wrap: true, shrink: true })
      return ui.frame({ direction: "col", gap: 12, pad: 16, focusReturn: "add-name" }, [
        header,
        ui.col({ gap: 14 }, [
          ui.col({ gap: 4 }, [
            fieldLabel("Name"),
            ui.field({
              key: "add-name",
              editor: nameEditor,
              label: "Name",
              placeholder: "e.g. Work (leave empty for Codex 1, 2, ...)",
              disabled: add.busy,
              onSubmit: () => void submitAddProfile(),
            }),
          ]),
          s
            ? ui.col({ gap: 6 }, [
                ui.row({ gap: 4, align: "start" }, [hint("ID"), mono(s.id)]),
                ui.row({ gap: 4, align: "start" }, [hint("Folder"), mono(s.codexHome)]),
                s.error ? alert(s.error, "danger") : null,
              ])
            : null,
        ]),
        ui.row({ gap: 8, align: "center", justify: "end" }, [
          ui.button({ text: "Cancel", variant: "neutral", onPress: () => Dialog.Close() }),
          ui.button({ text: "Add", variant: "contrast", loading: add.busy, disabled: Boolean(fresh?.error), onPress: () => void submitAddProfile() }),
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
        duration: 10,
      })
    },
  })

  ctx.AddCommand({
    id: "refresh-models",
    title: "Codex Multiuser: Refresh Models",
    description: "Ask Codex for every profile's model list now",
    keywords: "codex models refresh reload list update new",
    section: "model",
    slash: { name: "codex-refresh-models" },
    run: () => refreshModels(),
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
