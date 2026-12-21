// Session linking: the model in one OpenCode session can start sessions in the project and
// message other sessions. Shared by the Claude, Codex and Antigravity plugins (each keeps an
// identical copy); the tools are registered once, by whichever plugin loads first.
//
// - session_spawn: a new session in the project, by default a child of the caller (OpenCode sends
//   each of the child's replies back to it). The app's session list leaves child sessions out.
//   `independent` makes a top-level session instead, which it shows.
// - session_send: a message into another session of the project, as a synthetic message that
//   names the sender. Parent, children, siblings, sessions the caller started and sessions that
//   wrote to the caller need no approval; any other session asks the user first (OpenCode's
//   permission prompt; "always" remembers that session).
// - session_list: the project's sessions, with their state and relation to the caller.
//
// OpenCode's own `opencode.session.create` and `session.move` are refused when called (they would
// make a session the caller isn't linked to, or move the chat): see blockedSessionTool.

export const SESSION_SPAWN_TOOL = "session_spawn"
export const SESSION_SEND_TOOL = "session_send"
export const SESSION_LIST_TOOL = "session_list"
export const SESSION_LINK_TOOLS = [SESSION_SPAWN_TOOL, SESSION_SEND_TOOL, SESSION_LIST_TOOL] as const

/** Permission action for messaging a session the caller isn't linked to (asks by default). */
export const SESSION_LINK_ACTION = "session_link.message"
/** Key in a delivered message's metadata (and a spawned session's metadata). */
export const SESSION_LINK_METADATA = "sessionLink"
/**
 * Messages from other sessions (session_send, spawn prompts, children's results) a session may take
 * in since its last message from the user before session_send refuses: stops two sessions from
 * messaging each other forever. A user message resets it.
 */
export const MAX_SESSION_MESSAGES = 20

const LIST_PAGE = 100
/** Title lookups read at most this many pages; beyond that the session must be named by ID. */
const LIST_PAGES = 20

export type SessionRelation = "parent" | "child" | "sibling" | "started" | "starter" | "wrote-to-you"

/** What the tools need from OpenCode (each plugin adapts its own context to this). */
export interface SessionLinkApi {
  get(sessionID: string): Promise<any>
  list(query: { project?: string; directory?: string; parentID?: string; limit?: number; order?: "asc" | "desc"; cursor?: unknown }): Promise<any>
  create(input: Record<string, unknown>): Promise<any>
  synthetic(input: Record<string, unknown>): Promise<any>
  /** The session's stored messages (OpenCode's `session.context`). */
  context(sessionID: string): Promise<any>
  /** OpenCode's permission check: resolves when allowed, rejects when the user declines. */
  assert(input: Record<string, unknown>): Promise<void>
}

export interface SessionLinkCallContext {
  readonly sessionID: string
  readonly agent?: string
  readonly messageID?: string
  readonly id?: string
}

export interface SessionLinkTool {
  readonly name: string
  readonly description: string
  readonly input: Record<string, unknown>
  /** Offered as a regular tool, not only inside Code Mode: models find it without searching. */
  readonly options: { readonly codemode: false }
  readonly execute: (input: any, context: SessionLinkCallContext) => Promise<{ content: string }>
}

const data = <T = any>(value: any): T => (value && typeof value === "object" && "data" in value && !Array.isArray(value) ? value.data : value)
const items = (value: any): any[] => {
  const unwrapped = data(value)
  return Array.isArray(unwrapped) ? unwrapped : []
}

function toMillis(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  const ms = (value as any)?.epochMilliseconds ?? (value as any)?.epochMillis
  return typeof ms === "number" ? ms : undefined
}

/** "running" while a session's latest execution started after the previous one ended. */
export function sessionState(info: any): string {
  const busy = toMillis(info?.time?.busy)
  const idle = toMillis(info?.time?.idle)
  if (busy !== undefined && (idle === undefined || busy > idle)) return "running"
  return typeof info?.outcome === "string" ? info.outcome : "idle"
}

/**
 * The session that started this top-level one with session_spawn. OpenCode copies metadata into a
 * fork and into child sessions (subagents): there it says nothing, and a child has its parentID.
 */
function spawnedBy(info: any): string | undefined {
  const id = info?.fork || info?.parentID ? undefined : info?.metadata?.[SESSION_LINK_METADATA]?.spawnedBy
  return typeof id === "string" && id ? id : undefined
}

/** How `to` relates to `from`, when they are linked (without looking at messages). */
export function sessionRelation(from: any, to: any): SessionRelation | undefined {
  if (!from || !to || from.id === to.id) return undefined
  if (from.parentID && to.id === from.parentID) return "parent"
  if (to.parentID === from.id) return "child"
  if (from.parentID && to.parentID === from.parentID) return "sibling"
  if (spawnedBy(to) === from.id) return "started"
  if (spawnedBy(from) === to.id) return "starter"
  return undefined
}

/** True for a message from another session (session_send, a spawn prompt, a child's result). */
function fromAnotherSession(item: any): boolean {
  if (item?.type !== "synthetic") return false
  return Boolean(item.metadata?.[SESSION_LINK_METADATA]) || item.metadata?.source === "subagent"
}

/** Messages from other sessions since the session's last message from the user. */
export function sessionMessagesSinceUser(context: readonly any[]): number {
  let count = 0
  for (let i = context.length - 1; i >= 0; i--) {
    const item = context[i]
    if (item?.type === "user") break
    if (fromAnotherSession(item)) count++
  }
  return count
}

/** True when `senderID` sent `sessionID` a session message (one a fork copied was sent to the original). */
export function wroteToSession(context: readonly any[], senderID: string, sessionID: string): boolean {
  return context.some((item) => {
    const link = item?.type === "synthetic" ? item.metadata?.[SESSION_LINK_METADATA] : undefined
    return link?.from === senderID && link?.to === sessionID
  })
}

const attr = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/"/g, "'").replace(/[<>]/g, "").slice(0, 200)
/** The body can't close the tag early. */
const body = (text: string) => text.replace(/<\/session-message\s*>/gi, "</session-message (quoted)>")

/** The message the receiving session's model sees; `task` for the one that starts a new session. */
export function sessionMessageText(from: any, to: any, text: string, task = false): string {
  const relation = sessionRelation(to, from)
  const replyHint = to.parentID === from.id
    ? "This session is your parent: your replies reach it on their own. Just answer here; there's no need to call a tool to reply."
    : task
    ? `This session started you as a session of the user's own: answer here, where the user reads it. It needs no report; if you have a question for it, call the ${SESSION_SEND_TOOL} tool with to="${from.id}".`
    : `Your replies don't reach this session on their own: to answer, call the ${SESSION_SEND_TOOL} tool with to="${from.id}". Don't send a message only to acknowledge.`
  return [
    `<session-message from="${from.id}" title="${attr(from.title ?? "")}"${relation ? ` relation="${relation}"` : ""}>`,
    body(text),
    "</session-message>",
    `(A message from another OpenCode session of this project, not from the user. ${replyHint})`,
  ].join("\n")
}

/** Model reference from "provider/model" (or the caller's own model). */
function modelRef(value: unknown, fallback: any): any {
  const text = typeof value === "string" ? value.trim() : ""
  const slash = text.indexOf("/")
  if (slash > 0 && slash < text.length - 1) return { providerID: text.slice(0, slash), id: text.slice(slash + 1) }
  if (text) throw new Error(`model must be "provider/model" (for example codex-default/gpt-6.2-sol), not "${text}".`)
  return fallback && typeof fallback === "object" ? fallback : undefined
}

/** The session's project ID; none for OpenCode's "global" one, which every folder outside git shares. */
function projectOf(info: any): string | undefined {
  const id = info?.projectID
  return typeof id === "string" && id && id !== "global" ? id : undefined
}

/** A directory for comparing: Windows paths ignore case and slash direction. */
function directoryKey(info: any): string | undefined {
  const directory = info?.location?.directory
  if (typeof directory !== "string" || !directory) return undefined
  const windows = /^[a-z]:[\\/]/i.test(directory) || directory.startsWith("\\\\")
  const path = windows ? directory.replace(/\\/g, "/").toLowerCase() : directory
  return path.replace(/\/+$/, "") || "/"
}

/** True when both sessions belong to the same project (its ID, or else the same directory). */
export function sameProject(a: any, b: any): boolean {
  const pa = projectOf(a)
  const pb = projectOf(b)
  if (pa || pb) return pa === pb
  const da = directoryKey(a)
  return da !== undefined && da === directoryKey(b)
}

/** The project's sessions, newest first, up to `pages` pages; `complete` when none were left out. */
async function projectSessions(api: SessionLinkApi, from: any, pages = LIST_PAGES): Promise<{ sessions: any[]; complete: boolean }> {
  const project = projectOf(from)
  const directory = from.location?.directory
  const scope = project ? { project } : directory ? { directory } : undefined
  if (!scope) throw new Error("This session's project couldn't be determined.")
  const all: any[] = []
  let cursor: unknown
  for (let page = 0; page < pages; page++) {
    const result = await api.list({ ...scope, limit: LIST_PAGE, order: "desc", ...(cursor ? { cursor } : {}) })
    const rows = items(result)
    all.push(...rows)
    cursor = Array.isArray(result) ? undefined : (result as any)?.cursor?.next
    if (!cursor || rows.length === 0) {
      cursor = undefined
      break
    }
  }
  return { sessions: all.filter((s) => s?.id && sameProject(from, s)), complete: !cursor }
}

/** A session by ID, or by title among the project's sessions (exact, then a unique partial match). */
export async function resolveSession(api: SessionLinkApi, target: string, from: any): Promise<any> {
  const wanted = target.trim()
  if (!wanted) throw new Error("Say which session: its ID (ses_...) or title.")
  if (/^ses_[A-Za-z0-9]+$/.test(wanted)) {
    const found = data(await api.get(wanted).catch(() => undefined))
    if (!found?.id) throw new Error(`No session has the ID ${wanted}.`)
    if (!sameProject(from, found)) throw new Error(`Session ${wanted} belongs to another project: only this project's sessions can be reached.`)
    return found
  }
  const { sessions, complete } = await projectSessions(api, from)
  const lower = wanted.toLowerCase()
  const exact = sessions.filter((s) => (s.title ?? "").trim().toLowerCase() === lower)
  const partial = exact.length ? exact : sessions.filter((s) => (s.title ?? "").toLowerCase().includes(lower))
  // Sessions beyond the pages read might have the same title: only an ID is certain then.
  if (!complete) throw new Error(`This project has too many sessions to find "${wanted}" by title. Use its ID (${SESSION_LIST_TOOL} shows the newest).`)
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    throw new Error(`More than one session matches "${wanted}": ${partial.slice(0, 8).map((s) => `"${s.title}" (${s.id})`).join(", ")}. Use the session ID.`)
  }
  throw new Error(`No session in this project is titled "${wanted}". ${SESSION_LIST_TOOL} lists them.`)
}

export const SESSION_SPAWN_DESCRIPTION = [
  "Start a new OpenCode session in this project to work on a task.",
  "Use this whenever the user asks for a new session (\"create a session for this\", \"start a session that handles X\"); it is not the same as a subagent.",
  "By default it is your child: each of its replies comes back to you and starts a new turn here, so end your turn instead of waiting or checking on it. You can message it with session_send. The app's session list doesn't show child sessions.",
  "With independent=true it is a top-level session instead, which the list shows: it doesn't report back, and you can still message it with session_send. Only for a user who asks to see the session in the list, to talk to it there, or for one that is independent of this one. \"Create a new session for this\" alone means a child: leave independent out.",
  "It starts working on `prompt` at once. Returns its ID and title.",
].join(" ")

export const SESSION_SEND_DESCRIPTION = [
  "Send a message to another OpenCode session of this project, by its ID (ses_...) or title.",
  "Your parent, your children, your siblings, sessions you started and sessions that messaged you can be reached directly.",
  "Message any other session only when the user named it (by title or ID); the user is asked to approve.",
  "The other session sees which session sent it. A child's replies come back to you on their own; other sessions answer with session_send.",
].join(" ")

export const SESSION_LIST_DESCRIPTION =
  "List this project's OpenCode sessions, newest first: title, ID, state (running or idle) and how each relates to you (parent, child, sibling, started, wrote-to-you)."

/** The three tools, bound to an OpenCode API. */
export function sessionLinkTools(api: SessionLinkApi): SessionLinkTool[] {
  const self = async (sessionID: string) => {
    const info = data(await api.get(sessionID))
    if (!info?.id) throw new Error("This session's record couldn't be read.")
    return info
  }
  const contextOf = async (sessionID: string) => items(await api.context(sessionID).catch(() => []))
  /** For sending: the loop guard can't count without the history, so a failed read stops the send. */
  const strictContextOf = async (sessionID: string) => {
    const history = await api.context(sessionID).catch(() => undefined)
    if (history === undefined || history === null) throw new Error("This session's history couldn't be read, so the message wasn't sent. Try again.")
    return items(history)
  }

  const deliver = async (from: any, to: any, text: string, task = false) => {
    await api.synthetic({
      sessionID: to.id,
      text: sessionMessageText(from, to, text, task),
      description: `Message from ${from.title || from.id}`,
      metadata: { source: "session-link", [SESSION_LINK_METADATA]: { from: from.id, to: to.id } },
    })
  }

  return [
    {
      name: SESSION_SPAWN_TOOL,
      description: SESSION_SPAWN_DESCRIPTION,
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short title for the session." },
          prompt: { type: "string", description: "The task: what the new session should do. It starts on it at once." },
          model: { type: "string", description: "Optional model as provider/model (for example codex-default/gpt-6.2-sol). Default: your own model." },
          agent: { type: "string", description: "Optional OpenCode agent (for example build or plan). Default: OpenCode's default agent." },
          independent: { type: "boolean", description: "Leave out unless the user asked for a session shown in the session list or independent of this one: then true, and its replies don't come back to you." },
        },
        required: ["title", "prompt"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const from = await self(context.sessionID)
        const title = String(input?.title ?? "").trim()
        const prompt = String(input?.prompt ?? "").trim()
        if (!title || !prompt) throw new Error("session_spawn needs a title and a prompt.")
        const model = modelRef(input?.model, from.model)
        const independent = input?.independent === true
        const created = data(await api.create({
          // A child inherits the caller's permission rules; a top-level session has to be given them.
          ...(independent ? { location: from.location, ...(from.permissions ? { permissions: from.permissions } : {}) } : { parentID: from.id }),
          title,
          ...(model ? { model } : {}),
          ...(typeof input?.agent === "string" && input.agent.trim() ? { agent: input.agent.trim() } : {}),
          metadata: { ...(independent ? {} : from.metadata ?? {}), [SESSION_LINK_METADATA]: { spawnedBy: from.id } },
        }))
        if (!created?.id) throw new Error("OpenCode didn't return the new session.")
        await deliver(from, created, prompt, true)
        return {
          content: independent
            ? `Started the top-level session "${created.title ?? title}" (${created.id}). It doesn't report back on its own; message it with ${SESSION_SEND_TOOL}.`
            : `Started "${created.title ?? title}" (${created.id}) as your child: its reply comes back to you on its own and starts a new turn here. Don't wait for it or check on it.`,
        }
      },
    },
    {
      name: SESSION_SEND_TOOL,
      description: SESSION_SEND_DESCRIPTION,
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          to: { type: "string", description: "The session's ID (ses_...) or title." },
          text: { type: "string", description: "The message." },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const text = String(input?.text ?? "").trim()
        if (!text) throw new Error("session_send needs a message.")
        const from = await self(context.sessionID)
        const to = await resolveSession(api, String(input?.to ?? ""), from)
        if (to.id === from.id) throw new Error("That is this session.")
        const history = await strictContextOf(from.id)
        const received = sessionMessagesSinceUser(history)
        if (received >= MAX_SESSION_MESSAGES) {
          return {
            content: `Not sent: this session has taken in ${received} messages from other sessions since the user last wrote. Ask the user before continuing the exchange.`,
          }
        }
        const linked = sessionRelation(from, to) ?? (wroteToSession(history, to.id, from.id) ? "wrote-to-you" : undefined)
        if (!linked) {
          await api.assert({
            sessionID: from.id,
            ...(context.agent ? { agent: context.agent } : {}),
            action: SESSION_LINK_ACTION,
            resources: [to.id],
            save: [to.id],
            metadata: { to: to.title ?? to.id, message: text.slice(0, 500) },
            ...(context.messageID && context.id ? { source: { type: "tool", messageID: context.messageID, id: context.id } } : {}),
          })
        }
        await deliver(from, to, text)
        return { content: `Sent to "${to.title ?? to.id}" (${to.id}), ${sessionState(to)} when sent.` }
      },
    },
    {
      name: SESSION_LIST_TOOL,
      description: SESSION_LIST_DESCRIPTION,
      options: { codemode: false },
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_input, context) => {
        const from = await self(context.sessionID)
        // OpenCode gives a cursor even when nothing follows: the second page tells whether there is more.
        const [found, history] = await Promise.all([projectSessions(api, from, 2), contextOf(from.id)])
        const sessions = found.sessions.slice(0, LIST_PAGE)
        const complete = found.complete && found.sessions.length <= LIST_PAGE
        if (sessions.length === 0) return { content: "This project has no sessions." }
        const rows = sessions.map((s) => {
          const relation = s.id === from.id ? "you" : sessionRelation(from, s) ?? (wroteToSession(history, s.id, from.id) ? "wrote-to-you" : undefined)
          return `- ${s.title || "(untitled)"} | ${s.id} | ${sessionState(s)}${relation ? ` | ${relation}` : ""}`
        })
        const heading = complete
          ? `${sessions.length} session${sessions.length === 1 ? "" : "s"} in this project:`
          : `The newest ${sessions.length} sessions of this project (there are more):`
        return { content: [heading, ...rows].join("\n") }
      },
    },
  ]
}

/** Adds `session_link.message -> ask` right after a catch-all allow (the user's own rules still win). */
export function insertSessionLinkAsk(rules: any[]): void {
  // A rule for one session (an "always" answer) doesn't cover the others: only a catch-all does.
  if (!Array.isArray(rules) || rules.some((rule) => rule?.action === SESSION_LINK_ACTION && rule?.resource === "*")) return
  const fallback = rules.findIndex((rule) => rule?.action === "*" && rule?.resource === "*" && rule?.effect === "allow")
  if (fallback >= 0) rules.splice(fallback + 1, 0, { action: SESSION_LINK_ACTION, resource: "*", effect: "ask" })
}

/**
 * Why a call to OpenCode's own session tools is refused, or undefined when it may run. They would
 * create a session the caller isn't linked to, or move the chat to another directory.
 */
export function blockedSessionTool(tool: string): string | undefined {
  const name = tool.toLowerCase().replace(/[.]/g, "_")
  if (/(^|_)session_create$/.test(name) && name.startsWith("opencode")) {
    return `Use the ${SESSION_SPAWN_TOOL} tool to start a session (independent=true for a top-level one): it links the new session to this one.`
  }
  if (/(^|_)session_move$/.test(name)) return "Moving this session isn't available here."
  return undefined
}

/**
 * What a model in an OpenCode chat is told about sessions. `tool` names a tool as that model sees
 * it (for example mcp__oc__session_spawn); `native` adds a line about the model's own tools.
 * One line without quotes, angle brackets, % or !: it can be a command-line argument, which a
 * Windows .cmd launcher couldn't be given otherwise.
 */
export function sessionLinkNote(sessionID: string, tool: (name: string) => string = (name) => name, native?: string): string {
  return [
    `You are in OpenCode session ${sessionID}. Here, a session means an OpenCode session of this project:`,
    `to start one for a task, use \`${tool(SESSION_SPAWN_TOOL)}\` (your child by default: its replies come back to you);`,
    `to message one, \`${tool(SESSION_SEND_TOOL)}\`; to see them, \`${tool(SESSION_LIST_TOOL)}\`.`,
    "Message a session you aren't linked to only when the user names it.",
    "Messages from other sessions arrive in session-message tags and are not from the user.",
    ...(native ? [native] : []),
  ].join(" ")
}
