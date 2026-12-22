import { For, Show, createEffect, createMemo, createSignal, getOwner, onCleanup, runWithOwner, untrack, type Accessor, type JSX, type Setter } from "solid-js"
import {
  Command,
  ComposerPill,
  Plugin,
  Style,
  type ComposerPillMenuProps,
  type ComposerPillTone,
  type ComposerPillView,
  type DialogHandle,
} from "@opencode/plugin/gui"
import { CodexMultiuserRpc } from "./rpc.js"
import { resetText, usageLines, windowLabel, type Usage, type UsageWindow } from "./usage-format.js"

type Mode = "ask" | "auto" | "full-access" | "plan"
type LoginMethod = "chatgpt" | "chatgptDeviceCode" | "apiKey"
type LoginPhase = "idle" | "starting" | "awaiting_browser" | "verifying" | "succeeded" | "cancelled" | "failed"

interface Profile {
  readonly id: string
  readonly name: string
  readonly codexHome: string
  readonly kind: "default" | "config" | "custom" | "discovered"
  readonly removable: boolean
}
interface Account { readonly type: string | null; readonly email: string | null; readonly plan: string | null; readonly signInRequired: boolean }
interface Login { readonly phase: LoginPhase; readonly url?: string; readonly userCode?: string; readonly message?: string }
interface ChatState { readonly fast: boolean; readonly mode: Mode; readonly codeMode: boolean; readonly activeCodeMode?: boolean; readonly resetRequired?: boolean }
interface ChatDefaults { readonly codeMode: boolean; readonly mode: Mode; readonly fast: boolean; readonly remember: boolean }
interface Suggestion { readonly id: string; readonly codexHome: string; readonly error: string | null }
type Sandbox = "ready" | "notConfigured" | "updateRequired" | "unknown"

interface CallOptions { readonly location?: { readonly directory: string }; readonly signal?: AbortSignal }
type Session = { readonly profileId: string; readonly sessionID: string }
type Call<I, O> = (input: I, options?: CallOptions) => Promise<O>
interface Client {
  listProfiles: Call<Record<string, never>, { readonly profiles: readonly Profile[] }>
  addProfile: Call<{ name?: string; id?: string }, Profile>
  removeProfile: Call<{ profileId: string; deleteHome?: boolean }, { readonly profiles: readonly Profile[]; readonly deletedHome: boolean; readonly stoppedCommands?: readonly string[] }>
  runningCommands: Call<{ profileId: string }, { readonly commands: readonly string[] }>
  accountStatus: Call<{ profileId: string }, Account>
  startLogin: Call<{ profileId: string; method: LoginMethod; apiKey?: string }, Login>
  loginState: Call<{ profileId: string }, Login>
  cancelLogin: Call<{ profileId: string }, { ok: boolean }>
  logout: Call<{ profileId: string; confirmDefault?: boolean }, { ok: boolean }>
  chatState: Call<Session, ChatState>
  setMode: Call<Session & { mode: Mode }, ChatState>
  setCodeMode: Call<Session & { codeMode: boolean }, ChatState>
  setFast: Call<Session & { fast: boolean }, { fast: boolean }>
  resetSession: Call<Session, { ok: boolean }>
  compactSession: Call<Session, { ok: boolean }>
  sandboxReadiness: Call<{ profileId: string }, { status: Sandbox }>
  setupSandbox: Call<{ profileId: string; mode: "elevated" | "unelevated" }, { ok: boolean }>
  refreshModels: Call<Record<string, never>, { readonly profiles: readonly RefreshedModels[] }>
  getUsage: Call<{ profileId: string; force?: boolean }, Usage>
  getActivity: Call<{ profileId: string; sessionID: string }, { readonly items: readonly Activity[] }>
  stopCommand: Call<Session & { id: string }, { ok: boolean }>
  getChatDefaults: Call<Record<string, never>, ChatDefaults>
  setChatDefaults: Call<Partial<ChatDefaults>, ChatDefaults>
  suggestProfile: Call<{ name?: string; id?: string }, Suggestion>
  readonly events?: {
    on(name: "usageChanged", handler: (event: { readonly data: Usage }) => void, options?: { signal?: AbortSignal }): () => void
    on(name: "activityChanged", handler: (event: { readonly data: { readonly profileId: string; readonly sessionID: string; readonly items: readonly Activity[] } }) => void, options?: { signal?: AbortSignal }): () => void
    on(name: "profilesChanged", handler: (event: { readonly data: { reason: string } }) => void, options?: { signal?: AbortSignal }): () => void
    on(name: "loginChanged", handler: (event: { readonly data: Login & { readonly profileId: string } }) => void, options?: { signal?: AbortSignal }): () => void
  }
}

/** A Codex subagent or command running now in a chat (live status from the server; never stored). */
interface Activity {
  readonly id: string
  readonly kind: "subagent" | "command"
  readonly label: string
  readonly description?: string
  readonly startedAt: number
  readonly tools: number
  readonly lastAction?: string
  /** A command: the subagent running it (absent for the chat's own commands). */
  readonly agent?: string
  /** A command: when it last printed anything (absent while it prints). */
  readonly quietSince?: number
}

/** "2 agents", "1 command", "3 running" (agents and commands). */
function runningLabel(items: readonly Activity[]): string {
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

const MODES: ReadonlyArray<{ readonly id: Mode; readonly label: string; readonly detail: string }> = [
  { id: "ask", label: "Ask", detail: "Asks before every edit and every command not known to be safe." },
  { id: "auto", label: "Auto", detail: "Codex default: works in the project, asks to go outside it." },
  { id: "full-access", label: "Full access", detail: "No sandbox and no prompts. Use with care." },
  { id: "plan", label: "Plan", detail: "Plans first, read-only, then asks to carry it out." },
]
const MODE_LABEL = Object.fromEntries(MODES.map((m) => [m.id, m.label])) as Record<Mode, string>
const LOGIN_ACTIVE: ReadonlySet<LoginPhase> = new Set(["starting", "awaiting_browser", "verifying"])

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

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  const message = (e as { message?: unknown } | null)?.message
  return typeof message === "string" && message ? message : String(e)
}

const QUOTA_STEP = 5
function quotaCircleSvg(percent: number): string {
  const outline = `<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/>`
  if (percent <= 0) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${outline}</svg>`
  if (percent >= 100) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${outline}<circle cx="8" cy="8" r="4.75" fill="currentColor"/></svg>`
  const r = 2.375
  const circumference = 2 * Math.PI * r
  const dash = ((percent / 100) * circumference).toFixed(3)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${outline}<circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-width="${2 * r}" stroke-dasharray="${dash} ${circumference.toFixed(3)}" transform="rotate(-90 8 8)"/></svg>`
}
const QUOTA_ICONS: Readonly<Record<string, string>> = Object.fromEntries(
  Array.from({ length: 100 / QUOTA_STEP + 1 }, (_, i) => [`quota${i * QUOTA_STEP}`, quotaCircleSvg(i * QUOTA_STEP)]),
)

const css = `
.cxm-pop { display: flex; flex-direction: column; gap: 10px; padding: 2px 4px 4px; min-width: 300px; max-width: 340px;
  color: var(--v2-text-text-base, #fafafa); font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, sans-serif);
  font-size: 13px; line-height: 18px; font-variant-numeric: tabular-nums; }
.cxm-status { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 9px; border-radius: 7px;
  background: var(--v2-background-bg-base, #161616); border: 0.5px solid var(--v2-border-border-muted, rgba(255,255,255,.08)); }
.cxm-status-main { display: flex; align-items: center; gap: 7px; min-width: 0; }
.cxm-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; background: var(--v2-text-text-faint, #777); }
.cxm-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.cxm-dot[data-state="warning"] { background: var(--v2-state-fg-warning, #f59e0b); }
.cxm-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }
.cxm-name { font-weight: 530; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cxm-chip { font-size: 11px; padding: 0 6px; border-radius: 999px; background: var(--v2-background-bg-weak, rgba(255,255,255,.06));
  color: var(--v2-text-text-weak, #a3a3a3); white-space: nowrap; }
.cxm-mono { font-family: var(--v2-font-family-mono, ui-monospace, monospace); }
.cxm-sec { display: flex; flex-direction: column; gap: 6px; }
.cxm-sec-head { display: flex; align-items: center; justify-content: space-between; }
.cxm-sec-toggle { width: 100%; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; text-align: left; }
.cxm-sec-toggle:hover .cxm-sec-title { color: var(--v2-text-text-base, #e5e5e5); }
.cxm-caret { display: inline-block; transition: transform .12s ease; }
.cxm-caret[data-open="true"] { transform: rotate(90deg); }
.cxm-sec-title { font-size: 11.5px; font-weight: 530; color: var(--v2-text-text-weak, #a3a3a3); text-transform: uppercase; letter-spacing: .3px; }
.cxm-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.cxm-seg { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; border-radius: 6px; cursor: pointer;
  font: inherit; color: inherit; background: var(--v2-background-bg-base, #161616); border: 0.5px solid var(--v2-border-border-muted, rgba(255,255,255,.08)); }
.cxm-seg[aria-pressed="true"] { border-color: var(--v2-border-border-strong, rgba(255,255,255,.3)); background: var(--v2-background-bg-weak, rgba(255,255,255,.06)); }
.cxm-seg:disabled { opacity: .6; cursor: default; }
.cxm-hint { margin: 0; font-size: 12px; color: var(--v2-text-text-weak, #a3a3a3); }
.cxm-act { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.cxm-act-top { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; }
.cxm-act-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cxm-act-stats { flex-shrink: 0; font-variant-numeric: tabular-nums; font-size: 11.5px; color: var(--v2-text-text-weak, #a3a3a3); }
.cxm-act-action { padding-left: 22px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px;
  font-family: var(--v2-font-family-mono, ui-monospace, monospace); color: var(--v2-text-text-weak, #a3a3a3); }
.cxm-note { margin: 0; font-size: 12px; color: var(--v2-state-fg-warning, #f59e0b); }
.cxm-alert { display: flex; gap: 6px; padding: 6px 8px; border-radius: 6px; font-size: 12px;
  background: var(--v2-state-bg-danger, rgba(248,113,113,.1)); color: var(--v2-state-fg-danger, #f87171); }
.cxm-alert-col { flex-direction: column; align-items: flex-start; }
.cxm-alert[data-tone="warning"] { background: var(--v2-state-bg-warning, rgba(245,158,11,.1)); color: var(--v2-state-fg-warning, #f59e0b); }
.cxm-card { display: flex; flex-direction: column; gap: 8px; padding: 8px 9px; border-radius: 7px;
  background: var(--v2-background-bg-base, #161616); border: 0.5px solid var(--v2-border-border-muted, rgba(255,255,255,.08)); }
.cxm-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.cxm-track { height: 4px; border-radius: 999px; background: var(--v2-background-bg-weak, rgba(255,255,255,.08)); overflow: hidden; }
.cxm-fill { height: 100%; background: var(--v2-state-fg-success, #4ade80); }
.cxm-fill[data-tone="warning"] { background: var(--v2-state-fg-warning, #f59e0b); }
.cxm-fill[data-tone="danger"] { background: var(--v2-state-fg-danger, #f87171); }
.cxm-link { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; color: var(--v2-text-text-weak, #a3a3a3);
  font: inherit; font-size: 12px; cursor: pointer; }
.cxm-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.cxm-actions > * { flex: 1 1 auto; }
.cxm-dlg { display: flex; flex-direction: column; gap: 14px; }
.cxm-dlg-footer { display: flex; gap: 8px; justify-content: flex-end; width: 100%; }
.cxm-profile { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 8px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255,255,255,.08)); }
.cxm-profile[data-active="true"] { border-color: var(--v2-border-border-strong, rgba(255,255,255,.3)); }
.cxm-profile-top { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.cxm-title-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.cxm-path { font-size: 12px; color: var(--v2-text-text-weak, #a3a3a3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cxm-code { font-family: var(--v2-font-family-mono, ui-monospace, monospace); font-size: 16px; letter-spacing: 2px; font-weight: 600; }
.cxm-methods { display: flex; gap: 4px; }
`

export default Plugin.define({
  icons: QUOTA_ICONS,
  setup(ctx) {
    ctx.add(Style, css)
    const owner = getOwner()
    const openModal = (render: (dialog: DialogHandle) => JSX.Element) => runWithOwner(owner, () => ctx.dialogs.open(render))
    const rpc = () => ctx.client.rpc(CodexMultiuserRpc) as unknown as Client
    const opts = (directory?: string): CallOptions => ({ ...(directory ? { location: { directory } } : {}), signal: ctx.signal })
    const currentTarget = () => {
      const cur = ctx.sessions.current()
      if (!cur) return undefined
      return { sessionID: cur.id, directory: (cur as { directory?: string }).directory ?? cur.location?.directory }
    }
    const toastError = (title: string, err: unknown) => ctx.toast.show({ title, description: fmtErr(err), variant: "error" })

    // Shared state, keyed by profile (and session for chat state).
    const signalMap = <T,>() => {
      const map = new Map<string, [Accessor<T | undefined>, Setter<T | undefined>]>()
      return {
        get(key: string) {
          let entry = map.get(key)
          if (!entry) map.set(key, (entry = untrack(() => createSignal<T | undefined>(undefined))))
          return entry
        },
        clear: () => map.clear(),
      }
    }
    const [profiles, setProfiles] = createSignal<readonly Profile[] | undefined>(undefined)
    const [defaults, setDefaults] = createSignal<ChatDefaults | undefined>(undefined)
    const chats = signalMap<ChatState>()
    const accounts = signalMap<Account>()
    const logins = signalMap<Login>()
    const usages = signalMap<Usage>()
    const usageLoading = signalMap<boolean>()
    const sandboxes = signalMap<Sandbox>()
    const requested = new Set<string>()
    /** Running subagents per chat (`<session>\0<profile>`); a newer push always beats an older fetch. */
    const activities = signalMap<readonly Activity[]>()
    const activityGen = new Map<string, number>()
    const bumpActivity = (key: string) => {
      const next = (activityGen.get(key) ?? 0) + 1
      activityGen.set(key, next)
      return next
    }
    const loadActivity = (sessionID: string, profileId: string, directory?: string) => {
      if (!sessionID || !profileId) return
      const key = `${sessionID}\0${profileId}`
      const gen = bumpActivity(key)
      void rpc().getActivity({ profileId, sessionID }, opts(directory)).then(
        ({ items }) => { if (!ctx.signal.aborted && activityGen.get(key) === gen) activities.get(key)[1](items) },
        () => {},
      )
    }

    let profilesPromise: Promise<readonly Profile[] | undefined> | undefined
    const loadProfiles = (directory?: string, force = false) => {
      if (profilesPromise && !force) return profilesPromise
      const p = rpc().listProfiles({}, opts(directory)).then(
        ({ profiles: list }) => {
          if (!ctx.signal.aborted) setProfiles(list)
          return list
        },
        () => undefined,
      ).finally(() => { if (profilesPromise === p) profilesPromise = undefined })
      profilesPromise = p
      return p
    }
    const loadDefaults = (directory?: string) =>
      rpc().getChatDefaults({}, opts(directory)).then((d) => { if (!ctx.signal.aborted) setDefaults(d) }, () => {})
    const isProfile = (id: string | undefined): id is string => !!id && !!profiles()?.some((p) => p.id === id)
    const profileName = (id: string) => profiles()?.find((p) => p.id === id)?.name ?? id

    const refreshAccount = (profileId: string, directory?: string) =>
      rpc().accountStatus({ profileId }, opts(directory)).then((a) => { accounts.get(profileId)[1](a) }, () => {})
    const loadUsage = async (profileId: string, directory?: string, force = false) => {
      const [, setLoading] = usageLoading.get(profileId)
      setLoading(true)
      try {
        const u = await rpc().getUsage({ profileId, force }, opts(directory))
        usages.get(profileId)[1](u)
        return u
      } catch (err) {
        if (force) toastError("Couldn't read the rate limits", err)
        return undefined
      } finally {
        setLoading(false)
      }
    }
    const loadChat = (sessionID: string, profileId: string, directory?: string) =>
      rpc().chatState({ profileId, sessionID }, opts(directory)).then((s) => { chats.get(`${sessionID}\0${profileId}`)[1](s) }, () => {})

    /** Applies a sign-in state; the step from running to done shows the toast and refreshes the account. */
    const applyLogin = (profileId: string, state: Login, directory?: string) => {
      const [read, write] = logins.get(profileId)
      const was = untrack(read)?.phase ?? "idle"
      write(state)
      if (!LOGIN_ACTIVE.has(was) || LOGIN_ACTIVE.has(state.phase)) return
      if (state.phase === "succeeded") {
        ctx.toast.show({ title: `${profileName(profileId)}: signed in`, variant: "success" })
        void refreshAccount(profileId, directory)
        void loadUsage(profileId, directory, true)
      } else if (state.phase === "failed") {
        ctx.toast.show({ title: "Sign-in failed", description: state.message, variant: "error" })
      }
    }
    const startLogin = async (profileId: string, method: LoginMethod, directory?: string, apiKey?: string) => {
      try {
        logins.get(profileId)[1]({ phase: "starting" })
        const state = await rpc().startLogin({ profileId, method, ...(apiKey !== undefined ? { apiKey } : {}) }, opts(directory))
        applyLogin(profileId, state, directory)
        if (state.phase === "awaiting_browser" && state.url && method === "chatgpt") ctx.system.openExternal(state.url)
      } catch (err) {
        logins.get(profileId)[1]({ phase: "idle" })
        toastError("Couldn't start sign-in", err)
      }
    }
    const cancelLogin = (profileId: string, directory?: string) =>
      rpc().cancelLogin({ profileId }, opts(directory)).then(
        () => applyLogin(profileId, { phase: "cancelled" }, directory),
        (err) => toastError("Couldn't cancel sign-in", err),
      )

    const events = rpc().events
    const unsubs: Array<() => void> = []
    const hasEvents = typeof events?.on === "function"
    if (events && hasEvents) {
      unsubs.push(
        events.on("usageChanged", ({ data }) => { if (data?.profileId) usages.get(data.profileId)[1](data) }, { signal: ctx.signal }),
        events.on("activityChanged", ({ data }) => {
          if (!data?.profileId || !data.sessionID || !Array.isArray(data.items)) return
          const key = `${data.sessionID}\0${data.profileId}`
          bumpActivity(key)
          activities.get(key)[1](data.items)
        }, { signal: ctx.signal }),
        events.on("profilesChanged", () => { void loadProfiles(currentTarget()?.directory, true) }, { signal: ctx.signal }),
        events.on("loginChanged", ({ data }) => {
          if (!data?.profileId) return
          const { profileId, ...state } = data
          applyLogin(profileId, state, currentTarget()?.directory)
        }, { signal: ctx.signal }),
      )
    }
    /**
     * Fallback for hosts without RPC events only: polls the sign-in job while a sign-in card is on
     * screen; the caller stops it when the card (dialog or popover) closes.
     */
    const pollLogin = (profileId: string, directory?: string): (() => void) => {
      const timer = setInterval(() => {
        void rpc().loginState({ profileId }, opts(directory)).then((state) => applyLogin(profileId, state, directory), () => {})
      }, 1_000)
      return () => clearInterval(timer)
    }
    void loadProfiles()
    void loadDefaults()

    const useProfile = async (profileId: string): Promise<boolean> => {
      const screen = ctx.screen.current()
      if (!screen) return false
      const current = screen.composer.model()
      const server = ctx.sessions.current()?.server
      const ref = ctx.sessions.current()?.location
      const models = server?.data.location.model.list(ref) ?? []
      const ids = models.filter((m) => m.providerID === profileId).map((m) => m.modelID ?? m.id).filter(Boolean) as string[]
      if (current?.modelID && ids.includes(current.modelID)) ids.unshift(current.modelID)
      return ids.some((modelID) => screen.composer.setModel({ providerID: profileId, modelID }))
    }

    const resolveProfile = async (directory?: string): Promise<string | undefined> => {
      const composer = ctx.screen.current()?.composer.model()?.providerID
      if (isProfile(composer)) return composer
      const list = (await loadProfiles(directory)) ?? profiles() ?? []
      if (list.length <= 1) return list[0]?.id
      return runWithOwner(owner, () => ctx.dialogs.select({
        title: "Codex: select a profile",
        options: list.map((p) => ({ title: p.name, description: p.codexHome, value: p.id })),
      }))
    }

    // ---- Shared pieces --------------------------------------------------------------------------

    function SignInBlock(props: { readonly profileId: string; readonly directory?: string; readonly compact?: boolean }) {
      const login = () => logins.get(props.profileId)[0]()
      const account = () => accounts.get(props.profileId)[0]()
      const [apiKeyOpen, setApiKeyOpen] = createSignal(false)
      const [apiKey, setApiKey] = createSignal("")
      const active = () => LOGIN_ACTIVE.has(login()?.phase ?? "idle")
      if (!hasEvents) {
        createEffect(() => {
          if (!active()) return
          onCleanup(pollLogin(props.profileId, props.directory))
        })
      }
      const submitKey = async () => {
        const key = apiKey()
        setApiKey("")
        setApiKeyOpen(false)
        await startLogin(props.profileId, "apiKey", props.directory, key)
      }
      return (
        <Show when={active() || account()?.signInRequired || !props.compact}>
          <div class="cxm-card">
            <Show
              when={active()}
              fallback={
                <>
                  <Show when={account()?.signInRequired}>
                    <p class="cxm-hint">This profile isn't signed in.</p>
                  </Show>
                  <div class="cxm-methods">
                    <ctx.ui.Button size="small" variant="contrast" icon="lock" onClick={() => void startLogin(props.profileId, "chatgpt", props.directory)}>
                      Browser
                    </ctx.ui.Button>
                    <ctx.ui.Button size="small" variant="neutral" onClick={() => void startLogin(props.profileId, "chatgptDeviceCode", props.directory)}>
                      Device code
                    </ctx.ui.Button>
                    <ctx.ui.Button size="small" variant="neutral" onClick={() => setApiKeyOpen(!apiKeyOpen())}>
                      API key
                    </ctx.ui.Button>
                  </div>
                  <Show when={apiKeyOpen()}>
                    <ctx.ui.TextInput label="OpenAI API key" type="password" placeholder="sk-..." value={apiKey()} onInput={setApiKey}
                      onSubmit={() => void submitKey()} autofocus />
                    <ctx.ui.Button size="small" variant="contrast" disabled={!apiKey().trim()} onClick={() => void submitKey()}>
                      Save key
                    </ctx.ui.Button>
                  </Show>
                </>
              }
            >
              <div class="cxm-row">
                <span>{login()?.phase === "verifying" ? "Verifying..." : login()?.userCode ? "Enter this code in the browser" : "Finish signing in in your browser"}</span>
                <ctx.ui.Loader size="small" />
              </div>
              <Show when={login()?.userCode}>{(code) => <span class="cxm-code">{code()}</span>}</Show>
              <div class="cxm-actions">
                <Show when={login()?.url}>
                  {(url) => (
                    <>
                      <ctx.ui.Button size="small" variant="neutral" icon="link" onClick={() => ctx.system.openExternal(url())}>Open link</ctx.ui.Button>
                      <ctx.ui.Button size="small" variant="neutral" onClick={() => void ctx.system.copy(url())}>Copy link</ctx.ui.Button>
                    </>
                  )}
                </Show>
                <ctx.ui.Button size="small" variant="neutral" onClick={() => void cancelLogin(props.profileId, props.directory)}>Cancel</ctx.ui.Button>
              </div>
            </Show>
          </div>
        </Show>
      )
    }

    function UsageCard(props: { readonly profileId: string; readonly directory?: string }) {
      const usage = () => usages.get(props.profileId)[0]()
      const loading = () => !!usageLoading.get(props.profileId)[0]()
      const bar = (w: UsageWindow | null, fallback: string) => (
        <Show when={w}>
          {(win) => {
            const used = () => Math.max(0, Math.min(100, Math.round(win().usedPercent)))
            return (
              <div class="cxm-sec">
                <div class="cxm-row">
                  <span>{windowLabel(win(), fallback)} <span class="cxm-hint">{`${used()}% used`}</span></span>
                  <span class="cxm-hint">{resetText(win().resetsAt)}</span>
                </div>
                <div class="cxm-track">
                  <div class="cxm-fill" data-tone={used() >= 90 ? "danger" : used() >= 75 ? "warning" : undefined} style={{ width: `${used()}%` }} />
                </div>
              </div>
            )
          }}
        </Show>
      )
      return (
        <div class="cxm-sec">
          <div class="cxm-sec-head">
            <span class="cxm-sec-title">Rate limits</span>
            <button type="button" class="cxm-link" disabled={loading()} onClick={() => void loadUsage(props.profileId, props.directory, true)}>
              <Show when={loading()} fallback={<ctx.ui.Icon name="refresh" size="small" />}><ctx.ui.Loader size="small" /></Show>
              <span>Refresh</span>
            </button>
          </div>
          <div class="cxm-card">
            <Show when={usage()?.fetchedAt} fallback={<p class="cxm-hint">{usage()?.error ?? (loading() ? "Loading..." : "No data yet. Click Refresh.")}</p>}>
              {bar(usage()!.primary, "5 h")}
              {bar(usage()!.secondary, "Weekly")}
              <Show when={usage()!.limitReached}>
                <p class="cxm-note">Limit reached{usage()!.limitReached !== "true" ? `: ${usage()!.limitReached}` : ""}</p>
              </Show>
              <Show when={usage()!.credits && (usage()!.credits!.hasCredits || usage()!.credits!.unlimited)}>
                <p class="cxm-hint">Credits: {usage()!.credits!.unlimited ? "unlimited" : usage()!.credits!.balance ?? "available"}</p>
              </Show>
              <Show when={usage()!.resetCredits > 0}>
                <p class="cxm-hint">
                  {`Free limit resets available: ${usage()!.resetCredits}. The plugin never uses them; redeem one in Codex if you want to.`}
                </p>
              </Show>
            </Show>
          </div>
        </div>
      )
    }

    // ---- Popover ------------------------------------------------------------------------------

    function Popover(input: ComposerPillMenuProps) {
      const [saving, setSaving] = createSignal<string | null>(null)
      const [error, setError] = createSignal<string | null>(null)
      let lastProfile = ""
      const profileId = () => {
        const id = input.screen.composer.model()?.providerID
        if (isProfile(id)) lastProfile = id
        return lastProfile
      }
      const sessionID = () => input.session.id
      const directory = () => input.session.directory
      const key = () => `${sessionID()}\0${profileId()}`
      const chat = () => (profileId() ? chats.get(key())[0]() : undefined)
      const account = () => (profileId() ? accounts.get(profileId())[0]() : undefined)
      const sandbox = () => (profileId() ? sandboxes.get(profileId())[0]() : undefined)
      const mode = (): Mode => chat()?.mode ?? defaults()?.mode ?? "auto"
      const codeMode = () => chat()?.codeMode ?? defaults()?.codeMode ?? true
      const fast = () => chat()?.fast ?? defaults()?.fast ?? false
      // Running subagents, updated in place; the list is folded until opened, and its elapsed clock
      // runs only while it is open and shows anything.
      const running = (): readonly Activity[] => (profileId() ? activities.get(key())[0]() ?? [] : [])
      const anyRunning = createMemo(() => running().length > 0)
      const [runningOpen, setRunningOpen] = createSignal(false)
      const ticking = createMemo(() => anyRunning() && runningOpen())
      const [clock, setClock] = createSignal(Date.now())
      createEffect(() => {
        if (!ticking()) return
        setClock(Date.now())
        const timer = setInterval(() => setClock(Date.now()), 1_000)
        onCleanup(() => clearInterval(timer))
      })
      // A host without pushed events: refresh the list every few seconds while the popover is open.
      if (!hasEvents) {
        const poll = setInterval(() => loadActivity(sessionID(), profileId(), directory()), 5_000)
        onCleanup(() => clearInterval(poll))
      }
      const loadSandbox = (pid: string, dir?: string) =>
        rpc().sandboxReadiness({ profileId: pid }, opts(dir)).then(({ status }) => sandboxes.get(pid)[1](status), () => {})

      createEffect(() => {
        const pid = profileId()
        const sid = sessionID()
        const dir = directory()
        if (!pid) return
        untrack(() => {
          void loadChat(sid, pid, dir)
          loadActivity(sid, pid, dir)
          void refreshAccount(pid, dir)
          void loadUsage(pid, dir)
          void loadSandbox(pid, dir)
        })
      })

      const [sandboxSetup, setSandboxSetup] = createSignal<"elevated" | "unelevated" | null>(null)
      const [sandboxFailed, setSandboxFailed] = createSignal(false)
      /** Elevated is Codex's own default (one administrator prompt); unelevated is the fallback without admin rights. */
      const setupSandbox = async (setupMode: "elevated" | "unelevated") => {
        const pid = profileId()
        const dir = directory()
        if (!pid || sandboxSetup()) return
        setSandboxSetup(setupMode)
        setSandboxFailed(false)
        try {
          const { ok } = await rpc().setupSandbox({ profileId: pid, mode: setupMode }, opts(dir))
          if (ok) ctx.toast.show({ title: "Windows sandbox set up", variant: "success" })
          else setSandboxFailed(true)
        } catch (err) {
          setSandboxFailed(true)
          toastError("Couldn't set up the Windows sandbox", err)
        } finally {
          setSandboxSetup(null)
          await loadSandbox(pid, dir)
        }
      }

      const run = async (what: string, fn: () => Promise<unknown>) => {
        if (saving()) return
        setSaving(what)
        setError(null)
        try {
          await fn()
          if (defaults()?.remember) void loadDefaults(directory())
        } catch (err) {
          setError(fmtErr(err))
        } finally {
          setSaving(null)
        }
      }
      const session = () => ({ profileId: profileId(), sessionID: sessionID() })
      const setChat = (next: ChatState) => chats.get(key())[1](next)
      const selectMode = (m: Mode) => mode() !== m && run(`mode:${m}`, async () => setChat(await rpc().setMode({ ...session(), mode: m }, opts(directory()))))
      const selectCodeMode = (v: boolean) => run("codeMode", async () => setChat(await rpc().setCodeMode({ ...session(), codeMode: v }, opts(directory()))))
      const selectFast = (v: boolean) => run("fast", async () => {
        const res = await rpc().setFast({ ...session(), fast: v }, opts(directory()))
        setChat({ ...(chat() ?? { mode: mode(), codeMode: codeMode() }), fast: res.fast })
      })
      // A command's Stop: Codex ends that process only; the chat and its other work go on.
      const [stopping, setStopping] = createSignal<ReadonlySet<string>>(new Set())
      const stopCommand = async (item: Activity) => {
        if (stopping().has(item.id)) return
        setStopping(new Set([...stopping(), item.id]))
        try {
          const { ok } = await rpc().stopCommand({ ...session(), id: item.id }, opts(directory()))
          if (!ok) ctx.toast.show({ title: "The command had already ended", variant: "default" })
        } catch (err) {
          toastError("Couldn't stop the command", err)
        } finally {
          const next = new Set(stopping())
          next.delete(item.id)
          setStopping(next)
          loadActivity(sessionID(), profileId(), directory())
        }
      }
      const reset = () => run("reset", async () => {
        await rpc().resetSession(session(), opts(directory()))
        await loadChat(sessionID(), profileId(), directory())
        ctx.toast.show({ title: `${profileName(profileId())}: chat reset`, description: "The next message starts a new Codex thread.", variant: "success" })
      })

      const status = () => {
        const login = profileId() ? logins.get(profileId())[0]() : undefined
        if (login && LOGIN_ACTIVE.has(login.phase)) return { dot: "warning", text: "Signing in" }
        if (account()?.signInRequired) return { dot: "warning", text: "Sign in required" }
        if (error()) return { dot: "error", text: "Error" }
        if (account()) return { dot: "connected", text: account()?.email ?? "Signed in" }
        return { dot: "idle", text: "" }
      }

      return (
        <div class="cxm-pop">
          <div class="cxm-status" title={profiles()?.find((p) => p.id === profileId())?.codexHome}>
            <div class="cxm-status-main">
              <span class="cxm-dot" data-state={status().dot} aria-hidden="true" />
              <span class="cxm-name">{profileName(profileId())}</span>
              <span class="cxm-hint cxm-name">{status().text}</span>
            </div>
            <Show when={account()?.plan}>{(plan) => <span class="cxm-chip">{plan()}</span>}</Show>
          </div>

          <Show when={profileId()}>{(pid) => <SignInBlock profileId={pid()} directory={directory()} compact />}</Show>

          <Show when={error()}>{(err) => <div role="alert" class="cxm-alert">{err()}</div>}</Show>

          <div class="cxm-sec">
            <span class="cxm-sec-title">Mode</span>
            <div role="group" class="cxm-grid">
              <For each={MODES}>
                {(m) => (
                  <button type="button" class="cxm-seg" aria-pressed={mode() === m.id} disabled={saving() !== null} title={m.detail} onClick={() => void selectMode(m.id)}>
                    <span>{m.label}</span>
                    <Show when={saving() !== `mode:${m.id}`} fallback={<ctx.ui.Loader size="small" />}>
                      <Show when={mode() === m.id}><ctx.ui.Icon name="check-small" size="small" /></Show>
                    </Show>
                  </button>
                )}
              </For>
            </div>
            <p class="cxm-hint">{MODES.find((m) => m.id === mode())?.detail}</p>
          </div>

          <div class="cxm-sec">
            <ctx.ui.Switch label="OpenCode tools" description="Subagents, questions, MCP and Code Mode" checked={codeMode()}
              onChange={(v: boolean) => void selectCodeMode(v)} disabled={saving() !== null} />
            <Show when={chat()?.resetRequired} fallback={<p class="cxm-hint">Fixed when the chat's Codex thread starts; a change applies after Reset.</p>}>
              <p class="cxm-note">{`This chat's thread has OpenCode tools ${chat()?.activeCodeMode ? "on" : "off"}. Reset the chat to apply.`}</p>
            </Show>
            <ctx.ui.Switch label="Fast" description="Priority processing; uses your limits faster" checked={fast()}
              onChange={(v: boolean) => void selectFast(v)} disabled={saving() !== null} />
            <p class="cxm-hint">Reasoning effort is the model variant (low to ultra) in the model picker.</p>
          </div>

          <Show when={anyRunning()}>
            <div class="cxm-sec">
              <button type="button" class="cxm-sec-head cxm-sec-toggle" aria-expanded={runningOpen()} onClick={() => setRunningOpen(!runningOpen())}>
                <span class="cxm-sec-title"><span class="cxm-caret" data-open={runningOpen()} aria-hidden="true">▸</span> Running now</span>
                <span class="cxm-sec-title">{runningLabel(running())}</span>
              </button>
              <Show when={runningOpen()}>
              <For each={running()}>
                {(item) => (
                  <div class="cxm-act">
                    <div class="cxm-act-top">
                      <ctx.ui.Loader size="small" />
                      <span class="cxm-act-label" title={item.description ?? item.label}>{item.agent ? `${item.agent}: ${item.label}` : item.label}</span>
                      <span class="cxm-act-stats">
                        {formatElapsed(clock() - item.startedAt)}
                        {item.tools > 0 ? ` · ${item.tools} ${item.tools === 1 ? "tool" : "tools"}` : ""}
                      </span>
                      <Show when={item.kind === "command"}>
                        <ctx.ui.Button size="small" variant="neutral" disabled={stopping().has(item.id)} onClick={() => void stopCommand(item)}>
                          Stop
                        </ctx.ui.Button>
                      </Show>
                    </div>
                    <Show when={item.lastAction}>{(action) => <span class="cxm-act-action" title={action()}>{action()}</span>}</Show>
                    <Show when={item.quietSince}>{(since) => <span class="cxm-act-action">No output for {formatElapsed(clock() - since())}</span>}</Show>
                  </div>
                )}
              </For>
              </Show>
            </div>
          </Show>

          <Show when={profileId()}>{(pid) => <UsageCard profileId={pid()} directory={directory()} />}</Show>

          <Show when={sandbox() === "notConfigured" || sandbox() === "updateRequired"}>
            <div class="cxm-alert cxm-alert-col" data-tone="warning">
              <span>
                {sandbox() === "updateRequired" ? "The Windows sandbox needs an update." : "The Windows sandbox isn't set up yet."} Until then, Auto works like Ask and every command that isn't known to be safe asks first.
              </span>
              <Show when={sandboxSetup()}>
                <span>{sandboxSetup() === "elevated" ? "Setting up... approve the administrator prompt if Windows shows one." : "Setting up without administrator rights..."}</span>
              </Show>
              <Show when={sandboxFailed() && !sandboxSetup()}>
                <span>Setup didn't finish. You can retry, or set up a sandbox that doesn't need administrator rights.</span>
              </Show>
              <div class="cxm-actions">
                <ctx.ui.Button size="small" variant="neutral" busy={sandboxSetup() === "elevated"} disabled={sandboxSetup() !== null}
                  onClick={() => void setupSandbox("elevated")}>{sandboxFailed() ? "Retry" : "Set up"}</ctx.ui.Button>
                <Show when={sandboxFailed() || sandboxSetup() === "unelevated"}>
                  <ctx.ui.Button size="small" variant="neutral" busy={sandboxSetup() === "unelevated"} disabled={sandboxSetup() !== null}
                    onClick={() => void setupSandbox("unelevated")}>Without admin</ctx.ui.Button>
                </Show>
              </div>
            </div>
          </Show>

          <div class="cxm-actions">
            <ctx.ui.Button size="small" variant="neutral" icon="reset" busy={saving() === "reset"} onClick={() => void reset()}>Reset chat</ctx.ui.Button>
            <ctx.ui.Button size="small" variant="neutral" icon="plus" onClick={() => { input.close(); openAddProfileDialog() }}>Add profile</ctx.ui.Button>
            <ctx.ui.Button size="small" variant="neutral" icon="sliders" onClick={() => { input.close(); openManageDialog() }}>Manage</ctx.ui.Button>
          </div>
        </div>
      )
    }

    ctx.add(ComposerPill, {
      id: "controls",
      order: 1000,
      show(input): ComposerPillView | undefined {
        const providerID = input.screen.composer.model()?.providerID
        if (!isProfile(providerID)) return undefined
        const sessionID = input.session.id
        const directory = input.session.directory
        const chatKey = `${sessionID}\0${providerID}`
        const [readChat] = untrack(() => chats.get(chatKey))
        const [readAccount] = untrack(() => accounts.get(providerID))
        const [readUsage] = untrack(() => usages.get(providerID))
        if (!requested.has(chatKey)) {
          requested.add(chatKey)
          queueMicrotask(() => {
            void loadChat(sessionID, providerID, directory)
            if (!untrack(readAccount)) void refreshAccount(providerID, directory)
            if (!untrack(readUsage)) void loadUsage(providerID, directory)
          })
        }
        const [readActivity] = untrack(() => activities.get(chatKey))
        if (!requested.has(`activity\0${chatKey}`)) {
          requested.add(`activity\0${chatKey}`)
          queueMicrotask(() => loadActivity(sessionID, providerID, directory))
        }
        // Running subagents: "3 agents · Auto" (live status; the chat only has start/finish lines).
        const runningItems = readActivity() ?? []
        const modeLabel = MODE_LABEL[readChat()?.mode ?? defaults()?.mode ?? "auto"]
        const label = runningItems.length > 0 ? `${runningLabel(runningItems)} · ${modeLabel}` : modeLabel
        const account = readAccount()
        const usage = readUsage()
        let tone: ComposerPillTone | undefined = account?.signInRequired ? "warning" : undefined
        const title = `${profileName(providerID)}${account?.signInRequired ? " — Sign in required" : account?.email ? ` — ${account.email}` : ""}`
        const windows = [usage?.primary, usage?.secondary].filter((w): w is UsageWindow => !!w)
        if (!usage?.fetchedAt || !windows.length) return { icon: "brain", label, title, tone }
        const percent = Math.max(...windows.map((w) => w.usedPercent))
        const step = Math.min(100, Math.max(0, Math.round(percent / QUOTA_STEP) * QUOTA_STEP))
        if (percent >= 90) tone = "danger"
        else if (percent >= 75) tone = tone ?? "warning"
        return {
          icon: (ctx.icons as Readonly<Record<string, NonNullable<ComposerPillView["icon"]>>>)[`quota${step}`] ?? "brain",
          label: percent >= 75 ? `${Math.round(percent)}% · ${label}` : label,
          title: `${title}\n${usageLines(usage).join("\n")}`,
          tone,
        }
      },
      menu: (input) => Popover(input),
    })

    // ---- Settings -------------------------------------------------------------------------------

    function ChatDefaultsSettings(props: { readonly directory?: string }) {
      const [saving, setSaving] = createSignal(false)
      void loadDefaults(props.directory)
      const save = async (patch: Partial<ChatDefaults>) => {
        if (saving()) return
        setSaving(true)
        try {
          const next = await rpc().setChatDefaults(patch, opts(props.directory))
          if (ctx.signal.aborted) return
          setDefaults(next)
          // A chat without its own picks follows the defaults: refetch the open chat now, and the
          // others when their pill shows again.
          requested.clear()
          const target = currentTarget()
          const providerID = ctx.screen.current()?.composer.model()?.providerID
          if (target && isProfile(providerID)) {
            requested.add(`${target.sessionID}\0${providerID}`)
            void loadChat(target.sessionID, providerID, target.directory)
          }
        } catch (err) {
          toastError("Couldn't save the settings", err)
        } finally {
          setSaving(false)
        }
      }
      return (
        <div class="cxm-sec">
          <span class="cxm-sec-title">Settings: defaults for new chats</span>
          <Show when={defaults()} fallback={<div class="cxm-row"><ctx.ui.Loader size="small" /><span>Loading settings...</span></div>}>
            {(d) => (
              <>
                <ctx.ui.Switch label="OpenCode tools" description="OpenCode's subagents, questions, MCP servers and Code Mode, next to Codex's own tools."
                  checked={d().codeMode} onChange={(v: boolean) => void save({ codeMode: v })} disabled={saving()} />
                <p class="cxm-hint">A Codex thread keeps the tools it started with; changing this mid-chat applies after Reset.</p>
                <span class="cxm-sec-title">Mode</span>
                <div role="group" class="cxm-grid">
                  <For each={MODES}>
                    {(m) => (
                      <button type="button" class="cxm-seg" aria-pressed={d().mode === m.id} disabled={saving()} title={m.detail} onClick={() => void save({ mode: m.id })}>
                        <span>{m.label}</span>
                        <Show when={d().mode === m.id}><ctx.ui.Icon name="check-small" size="small" /></Show>
                      </button>
                    )}
                  </For>
                </div>
                <ctx.ui.Switch label="Fast" description="Priority processing for new chats; uses your limits faster."
                  checked={d().fast} onChange={(v: boolean) => void save({ fast: v })} disabled={saving()} />
                <ctx.ui.Switch label="Remember my last choice" description="Your latest pick in a chat becomes the default for the next new chat."
                  checked={d().remember} onChange={(v: boolean) => void save({ remember: v })} disabled={saving()} />
                <p class="cxm-hint">Stored in the plugin's own settings, never in a Codex home.</p>
              </>
            )}
          </Show>
        </div>
      )
    }

    // ---- Manage ---------------------------------------------------------------------------------

    function openManageDialog() {
      const directory = currentTarget()?.directory
      openModal((dialog) => {
        const [refreshing, setRefreshing] = createSignal(false)
        const refresh = async () => {
          setRefreshing(true)
          try {
            const list = (await loadProfiles(directory, true)) ?? []
            await Promise.all(list.map((p) => refreshAccount(p.id, directory)))
          } finally {
            setRefreshing(false)
          }
        }
        queueMicrotask(() => void refresh())
        const active = () => ctx.screen.current()?.composer.model()?.providerID
        const signOut = async (p: Profile) => {
          if (p.kind === "default") {
            const ok = await runWithOwner(owner, () => ctx.dialogs.confirm({
              title: "Sign out of the default Codex home?",
              description: "This also signs out the Codex app and CLI that use ~/.codex.",
              confirm: "Sign out",
              danger: true,
            }))
            if (!ok) return
          }
          try {
            await rpc().logout({ profileId: p.id, ...(p.kind === "default" ? { confirmDefault: true } : {}) }, opts(directory))
            // The cached quota belongs to the account that just signed out.
            usages.get(p.id)[1](undefined)
            await refreshAccount(p.id, directory)
          } catch (err) {
            toastError("Couldn't sign out", err)
          }
        }
        return (
          <ctx.ui.Dialog
            title="Manage Codex Profiles"
            description="One profile per Codex account, each with its own CODEX_HOME."
            size="large"
            footer={
              <div class="cxm-dlg-footer">
                <ctx.ui.Button variant="neutral" icon="refresh" busy={refreshing()} onClick={() => void refresh()}>Refresh</ctx.ui.Button>
                <ctx.ui.Button variant="neutral" icon="plus" onClick={() => { dialog.close(); openAddProfileDialog() }}>Add profile</ctx.ui.Button>
                <ctx.ui.Button variant="contrast" onClick={dialog.close}>Done</ctx.ui.Button>
              </div>
            }
          >
            <div class="cxm-dlg">
              <Show when={profiles()} fallback={<div class="cxm-row"><ctx.ui.Loader size="small" /><span>Loading profiles...</span></div>}>
                <For each={profiles()}>
                  {(p) => {
                    const account = () => accounts.get(p.id)[0]()
                    const login = () => logins.get(p.id)[0]()
                    const [showSignIn, setShowSignIn] = createSignal(false)
                    // The card closes once the account is signed in.
                    createEffect(() => { if (account() && !account()!.signInRequired) setShowSignIn(false) })
                    const isActive = () => active() === p.id
                    return (
                      <div class="cxm-profile" data-active={isActive() ? "true" : "false"}>
                        <div class="cxm-profile-top">
                          <div class="cxm-sec">
                            <div class="cxm-title-row">
                              <span class="cxm-name">{p.name}</span>
                              <span class="cxm-chip cxm-mono">{p.id}</span>
                              <Show when={p.kind === "default"}><span class="cxm-chip">Default</span></Show>
                              <span class="cxm-chip">{account() ? (account()!.signInRequired ? "Signed out" : "Signed in") : "..."}</span>
                              <Show when={account()?.plan}>{(plan) => <span class="cxm-chip">{plan()}</span>}</Show>
                            </div>
                            <Show when={account()?.email}>{(email) => <span class="cxm-hint">{email()}</span>}</Show>
                            <div class="cxm-title-row">
                              <span class="cxm-path" title={p.codexHome}>{p.codexHome}</span>
                              <Show when={ctx.desktop}>
                                <ctx.ui.IconButton icon="folder" label={`Reveal folder for ${p.name}`} size="small" variant="ghost-muted"
                                  onClick={() => void ctx.desktop?.reveal(p.codexHome)} />
                              </Show>
                            </div>
                          </div>
                          <div class="cxm-actions">
                            <ctx.ui.Button size="small" variant={isActive() ? "neutral" : "contrast"} disabled={isActive() || !ctx.screen.current()}
                              onClick={() => void useProfile(p.id).then((ok) => { if (!ok) ctx.toast.show({ title: "Open a chat to pick a profile" }) })}>
                              {isActive() ? "In use" : "Use"}
                            </ctx.ui.Button>
                            <Show when={account() && !account()!.signInRequired}
                              fallback={<ctx.ui.Button size="small" variant="neutral" icon="lock" onClick={() => setShowSignIn(!showSignIn())}>Sign in</ctx.ui.Button>}>
                              <ctx.ui.Button size="small" variant="neutral" onClick={() => void signOut(p)}>Sign out</ctx.ui.Button>
                            </Show>
                            <Show when={p.removable}>
                              <ctx.ui.Button size="small" variant="danger" icon="outline-trash" onClick={() => openRemoveDialog(p, directory)}>Remove</ctx.ui.Button>
                            </Show>
                          </div>
                        </div>
                        <Show when={p.kind === "default"}>
                          <p class="cxm-hint">Shared with the Codex app and CLI. It can't be removed, and the plugin never writes there.</p>
                        </Show>
                        <Show when={showSignIn() || LOGIN_ACTIVE.has(login()?.phase ?? "idle")}>
                          <SignInBlock profileId={p.id} directory={directory} />
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </Show>
              <ChatDefaultsSettings directory={directory} />
            </div>
          </ctx.ui.Dialog>
        )
      })
    }

    function openRemoveDialog(profile: Profile, directory?: string) {
      openModal((dialog) => {
        const [deleteHome, setDeleteHome] = createSignal(false)
        const [busy, setBusy] = createSignal(false)
        // Removing stops the profile's Codex, and with it every command it runs: said before and after.
        const [running, setRunning] = createSignal<readonly string[]>([])
        void rpc().runningCommands({ profileId: profile.id }, opts(directory)).then((res) => setRunning(res.commands), () => {})
        const remove = async () => {
          setBusy(true)
          try {
            const res = await rpc().removeProfile({ profileId: profile.id, deleteHome: deleteHome() }, opts(directory))
            setProfiles(res.profiles)
            const stopped = res.stoppedCommands?.length ? `Stopped ${res.stoppedCommands.map((command) => `\`${command}\``).join(", ")}.` : undefined
            const deleted = res.deletedHome ? `Deleted ${profile.codexHome}.` : undefined
            ctx.toast.show({ title: `Removed ${profile.name}`, description: [deleted, stopped].filter(Boolean).join(" ") || undefined, variant: "success" })
            dialog.close()
          } catch (err) {
            toastError("Couldn't remove the profile", err)
          } finally {
            setBusy(false)
          }
        }
        return (
          <ctx.ui.Dialog title={`Remove ${profile.name}?`} description="The profile disappears from OpenCode. Its chats stay."
            footer={
              <div class="cxm-dlg-footer">
                <ctx.ui.Button variant="neutral" onClick={dialog.close}>Cancel</ctx.ui.Button>
                <ctx.ui.Button variant="danger" busy={busy()} onClick={() => void remove()}>Remove</ctx.ui.Button>
              </div>
            }>
            <div class="cxm-dlg">
              <ctx.ui.Switch label="Also delete its Codex home" description={profile.codexHome} checked={deleteHome()} onChange={setDeleteHome} />
              <Show when={deleteHome()}><p class="cxm-note">This deletes the sign-in, history and settings in that folder.</p></Show>
              <Show when={running().length}>
                <p class="cxm-note" role="note">{`Removing it stops ${running().length === 1 ? "the command" : `the ${running().length} commands`} Codex is running: ${running().slice(0, 3).join(", ")}${running().length > 3 ? "…" : ""}.`}</p>
              </Show>
            </div>
          </ctx.ui.Dialog>
        )
      })
    }

    function openAddProfileDialog(initialName?: string) {
      const directory = currentTarget()?.directory
      openModal((dialog) => {
        const [name, setName] = createSignal(initialName ?? "")
        const [suggestion, setSuggestion] = createSignal<(Suggestion & { readonly name: string }) | undefined>(undefined)
        const [busy, setBusy] = createSignal(false)
        const [created, setCreated] = createSignal<Profile | undefined>(undefined)
        let seq = 0
        createEffect(() => {
          const value = name()
          const mine = ++seq
          const handle = setTimeout(() => {
            void rpc().suggestProfile(value.trim() ? { name: value } : {}, opts(directory)).then(
              (s) => { if (mine === seq) setSuggestion({ ...s, name: value }) },
              () => {},
            )
          }, 150)
          onCleanup(() => clearTimeout(handle))
        })
        /** The suggestion for the name as typed now; a quick Enter can beat the debounce. */
        const fresh = () => {
          const s = suggestion()
          return s && s.name === name() ? s : undefined
        }
        const submit = async () => {
          const s = fresh()
          if (busy() || s?.error) return
          setBusy(true)
          try {
            // Without a fresh suggestion the server derives (and checks) the id from the name itself.
            const trimmed = name().trim()
            const profile = await rpc().addProfile({ ...(trimmed ? { name: trimmed } : {}), ...(s ? { id: s.id } : {}) }, opts(directory))
            await loadProfiles(directory, true)
            setCreated(profile)
            void refreshAccount(profile.id, directory)
          } catch (err) {
            toastError("Couldn't add the profile", err)
          } finally {
            setBusy(false)
          }
        }
        return (
          <ctx.ui.Dialog title="Add Codex Profile" description="A separate Codex account with its own CODEX_HOME."
            footer={
              <div class="cxm-dlg-footer">
                <Show when={created()} fallback={
                  <>
                    <ctx.ui.Button variant="neutral" onClick={dialog.close}>Cancel</ctx.ui.Button>
                    <ctx.ui.Button variant="contrast" busy={busy()} disabled={!!fresh()?.error} onClick={() => void submit()}>Add</ctx.ui.Button>
                  </>
                }>
                  {(p) => (
                    <>
                      <ctx.ui.Button variant="neutral" disabled={!ctx.screen.current()} onClick={() => void useProfile(p().id)}>Use in this chat</ctx.ui.Button>
                      <ctx.ui.Button variant="contrast" onClick={dialog.close}>Done</ctx.ui.Button>
                    </>
                  )}
                </Show>
              </div>
            }>
            <div class="cxm-dlg">
              <Show when={created()} fallback={
                <>
                  <ctx.ui.TextInput label="Name" placeholder="e.g. Work (leave empty for Codex 1, 2, ...)" value={name()} onInput={setName}
                    onSubmit={() => void submit()} disabled={busy()} autofocus />
                  <Show when={suggestion()}>
                    {(s) => (
                      <div class="cxm-sec">
                        <span class="cxm-hint">ID <span class="cxm-mono">{s().id}</span></span>
                        <span class="cxm-hint">Folder <span class="cxm-mono">{s().codexHome}</span></span>
                        <Show when={s().error}>{(err) => <div class="cxm-alert">{err()}</div>}</Show>
                      </div>
                    )}
                  </Show>
                </>
              }>
                {(p) => (
                  <>
                    <p class="cxm-hint">{`${p().name} is ready. Sign in to use it:`}</p>
                    <SignInBlock profileId={p().id} directory={directory} />
                  </>
                )}
              </Show>
            </div>
          </ctx.ui.Dialog>
        )
      })
    }

    // ---- Slash commands -------------------------------------------------------------------------

    const withSession = async (title: string, fn: (target: Session, directory?: string) => Promise<void>) => {
      const target = currentTarget()
      if (!target) {
        ctx.toast.show({ title: "Open a chat first" })
        return
      }
      const profileId = await resolveProfile(target.directory)
      if (!profileId) return
      try {
        await fn({ profileId, sessionID: target.sessionID }, target.directory)
      } catch (err) {
        toastError(title, err)
      }
    }

    ctx.add(Command, (): Command => ({
      id: "add-profile",
      title: "Codex Multiuser: Add Profile",
      description: "Add and sign in to another Codex account",
      keywords: "codex profile account login add",
      section: "model",
      slash: { name: "codex-add-profile", arguments: true },
      run: (input) => openAddProfileDialog(typeof input === "string" && input.trim() ? input.trim() : undefined),
    }))
    ctx.add(Command, (): Command => ({
      id: "profiles",
      title: "Codex Multiuser: Manage Profiles",
      description: "Switch, sign in, remove profiles and set chat defaults",
      keywords: "codex profiles accounts manage settings",
      section: "model",
      slash: { name: "codex-profiles" },
      run: () => openManageDialog(),
    }))
    ctx.add(Command, (): Command => ({
      id: "reset",
      title: "Codex Multiuser: Reset Chat",
      description: "Start a new Codex thread for this chat",
      section: "session",
      slash: { name: "codex-reset" },
      run: () => withSession("Couldn't reset the chat", async (s, dir) => {
        await rpc().resetSession(s, opts(dir))
        await loadChat(s.sessionID, s.profileId, dir)
        ctx.toast.show({ title: `${profileName(s.profileId)}: chat reset`, variant: "success" })
      }),
    }))
    ctx.add(Command, (): Command => ({
      id: "usage",
      title: "Codex Multiuser: Show Rate Limits",
      section: "session",
      slash: { name: "codex-usage" },
      run: async () => {
        const directory = currentTarget()?.directory
        const profileId = await resolveProfile(directory)
        if (!profileId) return
        const u = await loadUsage(profileId, directory, true)
        if (!u) return
        const lines = usageLines(u)
        ctx.toast.show({
          title: `${profileName(profileId)}: rate limits`,
          description: u.error ?? (lines.length ? lines.join("\n") : "No rate-limit data from Codex yet."),
          variant: u.error ? "error" : "default",
          duration: 10_000,
        })
      },
    }))
    ctx.add(Command, (): Command => ({
      id: "refresh-models",
      title: "Codex Multiuser: Refresh Models",
      section: "model",
      slash: { name: "codex-refresh-models" },
      run: async () => {
        const toast = ctx.toast.show({ title: "Refreshing Codex models...", variant: "loading", persistent: true })
        try {
          const { profiles: done } = await rpc().refreshModels({}, opts(currentTarget()?.directory))
          ctx.toast.show({
            title: done.some((p) => !p.updated) ? "Some Codex models weren't refreshed" : "Codex models refreshed",
            description: fmtModelsToastBody(done),
            variant: "default",
            duration: 10_000,
          })
        } catch (err) {
          toastError("Couldn't refresh the models", err)
        } finally {
          toast.dismiss()
        }
      },
    }))
    ctx.add(Command, (): Command => ({
      id: "compact",
      title: "Codex Multiuser: Compact Thread",
      description: "Ask Codex to compact this chat's thread",
      section: "session",
      slash: { name: "codex-compact" },
      run: () => withSession("Couldn't compact the thread", async (s, dir) => {
        const toast = ctx.toast.show({ title: "Compacting the Codex thread...", variant: "loading", persistent: true })
        try {
          await rpc().compactSession(s, opts(dir))
          ctx.toast.show({ title: "Codex thread compacted", variant: "success" })
        } finally {
          toast.dismiss()
        }
      }),
    }))

    return () => {
      for (const unsub of unsubs) {
        try { unsub() } catch {}
      }
      requested.clear()
      for (const map of [chats, accounts, logins, usages, usageLoading, sandboxes]) map.clear()
    }
  },
})
