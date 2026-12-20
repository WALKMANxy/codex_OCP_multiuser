// The `subagents` OpenCode tool: the subagent sessions a chat started, with whether each is still
// running. A chat that lost track of them (its context was compacted, or a result arrived while it
// couldn't answer) can check instead of guessing: in a real chat, Claude reported four finished
// subagents as still running for an hour.

export const SUBAGENTS_TOOL_NAME = "subagents"

export const SUBAGENTS_TOOL_DESCRIPTION = [
  "List the subagent sessions this chat started, newest first, with each one's state",
  "(running, succeeded, failed, interrupted), agent, description and session ID.",
  "Use it before waiting for, reporting on or restarting subagents: a result you don't remember",
  "seeing may already be in, and a subagent you think is running may have finished.",
].join(" ")

export const SUBAGENTS_TOOL_INPUT = {
  type: "object",
  properties: {
    running_only: { type: "boolean", description: "Only subagents still running." },
  },
  additionalProperties: false,
} as const

export type SubagentState = "running" | "succeeded" | "failed" | "interrupted" | "idle"

export interface SubagentEntry {
  readonly sessionID: string
  readonly title?: string
  readonly agent?: string
  readonly state: SubagentState
  /** When the session was created (the order). */
  readonly createdAt?: number
  /** When its latest run started. */
  readonly startedAt?: number
  readonly endedAt?: number
}

/** A time from OpenCode's session record (a number, Date, DateTime or ISO string) in ms. */
export function toMillis(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  if (typeof value === "object") {
    const ms = (value as { epochMilliseconds?: unknown; epochMillis?: unknown }).epochMilliseconds
      ?? (value as { epochMillis?: unknown }).epochMillis
    if (typeof ms === "number") return ms
  }
  return undefined
}

/**
 * A child session's state: running while its latest execution started after the previous one
 * ended (OpenCode keeps the earlier end in `idle` while a new execution runs).
 */
export function subagentEntry(info: any): SubagentEntry | undefined {
  if (!info || typeof info.id !== "string") return undefined
  const busy = toMillis(info.time?.busy)
  const idle = toMillis(info.time?.idle)
  const running = busy !== undefined && (idle === undefined || busy > idle)
  const outcome = info.outcome
  const state: SubagentState = running
    ? "running"
    : outcome === "succeeded" || outcome === "failed" || outcome === "interrupted"
      ? outcome
      : "idle"
  return {
    sessionID: info.id,
    ...(typeof info.title === "string" && info.title ? { title: info.title } : {}),
    ...(typeof info.agent === "string" && info.agent ? { agent: info.agent } : {}),
    state,
    ...(toMillis(info.time?.created) !== undefined ? { createdAt: toMillis(info.time?.created) } : {}),
    ...(busy !== undefined ? { startedAt: busy } : {}),
    ...(!running && idle !== undefined ? { endedAt: idle } : {}),
  }
}

function ago(ms: number | undefined, now: number): string | undefined {
  if (ms === undefined) return undefined
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m ago`
}

/** The tool's answer: one line per subagent and a count by state. */
export function formatSubagents(entries: readonly SubagentEntry[], now = Date.now(), runningOnly = false, truncated = false): string {
  const shown = runningOnly ? entries.filter((e) => e.state === "running") : entries
  if (entries.length === 0) return "This chat has started no subagents."
  const counts = new Map<SubagentState, number>()
  for (const e of entries) counts.set(e.state, (counts.get(e.state) ?? 0) + 1)
  const summary = [...counts].map(([state, n]) => `${n} ${state}`).join(", ")
  if (shown.length === 0) return truncated
    ? `No subagent is running among the newest ${entries.length} (${summary}); this chat has more subagents than were listed.`
    : `No subagent is running (${summary}).`
  const lines = shown.map((e) => {
    const parts = [`[${e.state}] ${e.title ?? "(untitled)"}`]
    if (e.agent) parts.push(`agent=${e.agent}`)
    parts.push(`sessionID=${e.sessionID}`)
    const started = ago(e.startedAt, now)
    if (started) parts.push(`started ${started}`)
    const ended = ago(e.endedAt, now)
    if (ended) parts.push(`ended ${ended}`)
    return `- ${parts.join(" | ")}`
  })
  const more = truncated ? ["(Only the newest are listed: this chat has more subagents.)"] : []
  return [`${entries.length} subagent${entries.length === 1 ? "" : "s"} (${summary}):`, ...lines, ...more].join("\n")
}

type ListSessions = (input: { parentID: string; limit?: number; order?: "asc" | "desc"; cursor?: unknown }) => Promise<any>

/** The chat's child sessions (a few pages at most), newest first; `truncated` when there are more. */
export async function listSubagents(list: ListSessions, sessionID: string, maxPages = 5): Promise<{ entries: SubagentEntry[]; truncated: boolean }> {
  const entries: SubagentEntry[] = []
  let cursor: unknown
  for (let page = 0; page < maxPages; page++) {
    const result = await list({ parentID: sessionID, limit: 100, order: "desc", ...(cursor ? { cursor } : {}) })
    const data: any[] = Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data : []
    for (const info of data) {
      const entry = subagentEntry(info)
      if (entry) entries.push(entry)
    }
    cursor = Array.isArray(result) ? undefined : result?.cursor?.next
    if (!cursor || data.length === 0) {
      cursor = undefined
      break
    }
  }
  return { entries: entries.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)), truncated: Boolean(cursor) }
}
