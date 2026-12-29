import type { JSONValue, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { redactSecrets } from "./debug-stream.js"

/** Max characters kept from a single tool result forwarded to OpenCode. */
export const MAX_TOOL_RESULT_CHARS = 30_000
/** Max characters of a progress/subagent line snippet. */
const MAX_PROGRESS_SNIPPET = 160
const MAX_TITLE_CHARS = 80
/**
 * Items Codex makes only between model requests, once every tool call of the last one returned (a
 * delivered steer, a compaction). Not reasoning or messages: Codex runs a call while the rest of its
 * response streams, so those can come while a command is still in the foreground.
 */
const MOVED_ON_ITEMS: ReadonlySet<string> = new Set(["userMessage", "contextCompaction"])
export const BACKGROUND_NOTE = "Still running in the background. Codex can check on it later; Running now in the Codex popover can stop it."
/** Max characters of a subagent's latest action in the live status. */
export const MAX_ACTIVITY_ACTION = 120

/** A Codex subagent (child thread) running now, for the GUI's live status; never in the chat. */
export interface SubagentActivity {
  readonly id: string
  readonly kind: "subagent"
  label: string
  description?: string
  readonly startedAt: number
  tools: number
  lastAction?: string
}

/** One line, secrets redacted, capped. */
export function clean(text: string, max: number): string {
  return truncate(oneLine(redactSecrets(text)), max)
}

function toolCount(n: number): string {
  return n ? ` · ${n} ${n === 1 ? "tool" : "tools"}` : ""
}

/** The last part of a path (no folders, hosts or shares). */
function baseName(path: string | undefined): string | undefined {
  return path?.split(/[\\/]/).filter(Boolean).pop() || undefined
}

/** A command's program name, without its path, quotes or arguments. */
function programName(command: string | undefined): string {
  const first = (command ?? "").trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/)
  const program = (first?.[1] ?? first?.[2] ?? first?.[3] ?? "").split(/[\\/]/).pop()
  return program || "command"
}

/** An agent's display name: the last part of its Codex agent path (`/root/count_src` -> `count_src`). */
export function agentName(path: string | undefined): string | undefined {
  return path?.split("/").filter(Boolean).pop() || undefined
}

/** What a subagent's item does, for its live status (only tool items count). */
export function childAction(item: RecordObj): string | undefined {
  switch (item.type) {
    case "commandExecution": {
      // Codex's parse of the command (it sees through shell wrappers like powershell.exe -Command).
      // Only names and paths: arguments can carry secrets no pattern catches.
      const actions = Array.isArray(item.commandActions) ? item.commandActions.filter(isRecord) : []
      const action = actions[0]
      if (actions.length === 1 && action.type === "read") return `Read: ${baseName(asString(action.name) ?? asString(action.path)) ?? "file"}`
      if (actions.length === 1 && action.type === "listFiles") return `List: ${baseName(asString(action.path)) ?? "."}`
      if (actions.length === 1 && action.type === "search") return "Search files"
      return `Bash: ${programName(asString(action?.command) ?? asString(item.command))}`
    }
    case "fileChange":
      return `Edit: ${normalizeFileChanges(item.changes).map((c) => c.path).join(", ")}`
    case "mcpToolCall":
      return `${asString(item.server) ?? "mcp"}.${asString(item.tool) ?? "tool"}`
    case "dynamicToolCall":
      return asString(item.tool) ?? "tool"
    case "webSearch":
      return "Web search"
    default:
      return undefined
  }
}

/** `45s`, `4m 12s`, `1h 3m`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

const FINISHED_AGENT_STATES = new Set(["completed", "errored", "interrupted", "shutdown", "notFound"])

/** A subagent task this turn follows (the public part is the live status). */
interface AgentState extends SubagentActivity {
  /** Its start line was written. */
  announced: boolean
  /** The child turn doing the task, once the child thread's own events are seen. */
  turnId?: string
  /** The child's latest message, or a parent-side final message: the finish line's result. */
  result?: string
  /** A parent-side end signal (status) not yet confirmed by the child's own turn end. */
  parentEnd?: string
}

type RecordObj = Record<string, unknown>

interface EmittedTool {
  readonly name: string
  resolved: boolean
}

function isRecord(value: unknown): value is RecordObj {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** How long an item took, from Codex's own start and end times. */
function elapsedMs(item: RecordObj): number | undefined {
  const started = asNumber(item.startedAtMs)
  const completed = asNumber(item.completedAtMs)
  return started !== undefined && completed !== undefined && completed >= started ? completed - started : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function stringifyInput(input: unknown): string {
  if (input === undefined || input === null) return "{}"
  try {
    return JSON.stringify(input)
  } catch {
    return "{}"
  }
}

/** Flattens MCP `result.content` (or arbitrary JSON content blocks) to plain text. */
function mcpContentToText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) return ""
    return stringifyInput(content)
  }
  const chunks: string[] = []
  for (const block of content) {
    if (typeof block === "string") {
      chunks.push(block)
      continue
    }
    if (!isRecord(block)) continue
    if (block.type === "text" && typeof block.text === "string") {
      chunks.push(block.text)
    } else if (block.type === "image") {
      chunks.push("[image]")
    } else if (block.type === "audio") {
      chunks.push("[audio]")
    } else if (block.type === "resource" && isRecord(block.resource)) {
      const text = asString(block.resource.text)
      chunks.push(text ?? `[resource:${asString(block.resource.uri) ?? ""}]`)
    } else if (typeof block.type === "string") {
      chunks.push(`[${block.type}]`)
    } else {
      chunks.push(stringifyInput(block))
    }
  }
  return chunks.join("\n")
}

/** Flattens `dynamicToolCall.contentItems` to plain text. */
function dynamicContentToText(contentItems: unknown): string {
  if (!Array.isArray(contentItems)) return ""
  const chunks: string[] = []
  for (const item of contentItems) {
    if (!isRecord(item)) continue
    if (item.type === "inputText" && typeof item.text === "string") {
      chunks.push(item.text)
    } else if (item.type === "inputImage") {
      chunks.push("[image]")
    } else if (item.type === "inputAudio") {
      chunks.push("[audio]")
    } else if (typeof item.type === "string") {
      chunks.push(`[${item.type}]`)
    }
  }
  return chunks.join("\n")
}

interface NormalizedFileChange {
  readonly path: string
  readonly kind: { readonly type: string; readonly move_path?: string | null }
  readonly diff: string
}

function normalizeFileChanges(raw: unknown): NormalizedFileChange[] {
  if (!Array.isArray(raw)) return []
  const changes: NormalizedFileChange[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const path = asString(entry.path) ?? ""
    const rawKind = isRecord(entry.kind) ? entry.kind : {}
    const kindType = asString(rawKind.type) ?? "update"
    const movePath = asString(rawKind.move_path)
    const diff = asString(entry.diff) ?? ""
    changes.push({
      path,
      kind: movePath !== undefined ? { type: kindType, move_path: movePath } : { type: kindType },
      diff,
    })
  }
  return changes
}

function mapTodoStatus(status: unknown): "pending" | "in_progress" | "completed" {
  if (status === "inProgress" || status === "in_progress") return "in_progress"
  if (status === "completed") return "completed"
  return "pending"
}

function describeCommandItem(item: RecordObj): { toolName: string; title: string; input: RecordObj } {
  const command = asString(item.command) ?? ""
  const cwd = asString(item.cwd)
  const actions = Array.isArray(item.commandActions) ? item.commandActions.filter(isRecord) : []

  if (actions.length === 1) {
    const action = actions[0]
    if (action.type === "read") {
      const filePath = asString(action.path)
      if (filePath) {
        const name = asString(action.name) || filePath
        return {
          toolName: "read",
          title: truncate(oneLine(name), MAX_TITLE_CHARS),
          input: { filePath, ...(command ? { command } : {}) },
        }
      }
    } else if (action.type === "search") {
      const pattern = asString(action.query)
      if (pattern) {
        const path = asString(action.path)
        return {
          toolName: "grep",
          title: truncate(oneLine(path ? `${pattern} in ${path}` : pattern), MAX_TITLE_CHARS),
          input: { pattern, ...(path ? { path } : {}) },
        }
      }
    } else if (action.type === "listFiles") {
      const path = asString(action.path) ?? cwd ?? "."
      return {
        toolName: "list",
        title: truncate(oneLine(path), MAX_TITLE_CHARS),
        input: { path },
      }
    }
  }

  const description = truncate(oneLine(command), 120)
  return {
    toolName: "bash",
    title: truncate(oneLine(command), MAX_TITLE_CHARS) || "bash",
    input: {
      command,
      ...(cwd ? { cwd, workdir: cwd } : {}),
      ...(description ? { description } : {}),
    },
  }
}

/**
 * Pure translator from `codex app-server` turn notifications into AI SDK
 * `LanguageModelV3StreamPart`s for OpenCode.
 */
export class TurnTranslator {
  private readonly threadId: string
  private readonly turnId: string | undefined

  private openTextId: string | null = null
  private openReasoningId: string | null = null
  private syntheticCounter = 0

  /** Text/plan item ids that have already streamed deltas or emitted completed text. */
  private readonly streamedTextIds = new Set<string>()
  /** Reasoning item ids that have already streamed deltas or emitted completed reasoning. */
  private readonly streamedReasoningIds = new Set<string>()
  /** One-shot progress/error item ids already emitted (deduplicates started + completed). */
  private readonly seenItemIds = new Set<string>()

  /** Provider-executed tool calls emitted during this turn, keyed by item id. */
  private readonly emittedTools = new Map<string, EmittedTool>()
  /** Buffered commandExecution output deltas, keyed by item id. */
  private readonly commandOutputs = new Map<string, string>()
  /** Commands started in this turn and not ended yet, with their titles, keyed by item id. */
  private readonly runningCommands = new Map<string, string>()
  /** Commands shown as running in the background (their tool call already has its result). */
  private readonly backgroundCommands = new Set<string>()
  /** Latest fileChange patches, keyed by item id. */
  private readonly fileChanges = new Map<string, NormalizedFileChange[]>()
  /** Queued progress lines (subagents, warnings, etc.) flushed between text/reasoning blocks. */
  private progressQueue: string[] = []
  /** Codex's phase of each agent message (commentary, final_answer, ...), passed on to OpenCode. */
  private readonly textPhase = new Map<string, string>()
  /** Subagent tasks (child thread id) this turn follows: the chat gets only their start and finish lines. */
  private readonly agents = new Map<string, AgentState>()
  /** What is known about each child thread (name, model, task), kept across its tasks. */
  private readonly agentInfo = new Map<string, { label?: string; model?: string; description?: string }>()
  /** Prompt and model of a spawn call by item id: the new thread is only named when it completes. */
  private readonly spawnDetails = new Map<string, { description?: string; model?: string }>()
  /** Child threads whose task ended, with the child turn that ended it (only a new child turn restarts one). */
  private readonly finishedAgents = new Map<string, string | undefined>()
  private readonly onActivity?: () => void
  private readonly now: () => number

  constructor(opts: { threadId: string; turnId?: string; onActivity?: () => void; now?: () => number }) {
    this.threadId = opts.threadId
    this.turnId = opts.turnId
    this.onActivity = opts.onActivity
    this.now = opts.now ?? Date.now
  }

  /** Subagents running now (live status for the GUI). */
  get activity(): SubagentActivity[] {
    return [...this.agents.values()].map(({ id, kind, label, description, startedAt, tools, lastAction }) => ({
      id, kind, label, ...(description ? { description } : {}), startedAt, tools, ...(lastAction ? { lastAction } : {}),
    }))
  }

  /** Subagents whose end Codex hasn't reported: they go on after the turn (see endTurn). */
  unfinishedAgents(): (SubagentActivity & { turnId?: string; result?: string })[] {
    return [...this.agents.values()].filter((agent) => !agent.parentEnd).map(({ announced, parentEnd, ...agent }) => ({ ...agent }))
  }

  /** Whether the subagent's end was reported in this turn, by itself or by what started it. */
  agentFinished(threadId: string): boolean {
    return this.finishedAgents.has(threadId) || this.agents.get(threadId)?.parentEnd !== undefined
  }

  /** A subagent's name, once known (its spawn, its thread or its path). */
  agentLabel(threadId: string): string | undefined {
    return this.agents.get(threadId)?.label ?? this.agentInfo.get(threadId)?.label
  }

  private activityChanged(): void {
    try {
      this.onActivity?.()
    } catch {}
  }

  /** Records what is known about a child thread (from its spawn, its thread or its first message). */
  private learnAgent(threadId: string, details: { label?: string; model?: string; description?: string }): void {
    const info = this.agentInfo.get(threadId) ?? {}
    if (details.label) info.label = clean(details.label, MAX_TITLE_CHARS)
    if (details.model && !info.model) info.model = clean(details.model, MAX_TITLE_CHARS)
    if (details.description && !info.description) info.description = clean(details.description, MAX_PROGRESS_SNIPPET)
    this.agentInfo.set(threadId, info)
    const agent = this.agents.get(threadId)
    if (!agent) return
    if (info.label) agent.label = info.label
    if (!agent.description && info.description) agent.description = info.description
    this.activityChanged()
  }

  /**
   * Follows a subagent's task. `turnId` is its child turn when the child's own events are seen; only
   * a new child turn restarts a finished agent (late parent-side signals can't).
   */
  private trackAgent(threadId: string, turnId?: string): AgentState | undefined {
    const known = this.agents.get(threadId)
    if (known) {
      if (turnId && !known.turnId) known.turnId = turnId
      return known
    }
    if (this.finishedAgents.has(threadId)) {
      if (!turnId || this.finishedAgents.get(threadId) === turnId) return undefined
      // A new task for the same thread: its task description comes from the new turn.
      this.finishedAgents.delete(threadId)
      delete this.agentInfo.get(threadId)?.description
    }
    const info = this.agentInfo.get(threadId) ?? {}
    const agent: AgentState = {
      id: threadId,
      kind: "subagent",
      label: info.label || "subagent",
      ...(info.description ? { description: info.description } : {}),
      startedAt: this.now(),
      tools: 0,
      announced: false,
      ...(turnId ? { turnId } : {}),
    }
    this.agents.set(threadId, agent)
    this.activityChanged()
    return agent
  }

  /** The start line, written once the task is likely known (first child item, spawn result, or the end). */
  private announce(agent: AgentState, out: LanguageModelV3StreamPart[]): void {
    if (agent.announced) return
    agent.announced = true
    const model = this.agentInfo.get(agent.id)?.model
    this.queueProgress(`▸ Subagent ${agent.label} started${model ? ` (${model})` : ""}${agent.description ? `: ${agent.description}` : ""}`, out)
  }

  private finishAgent(
    threadId: string,
    status: string,
    result: string | undefined,
    out: LanguageModelV3StreamPart[],
    durationMs?: number,
  ): void {
    const agent = this.agents.get(threadId)
    if (!agent) return
    this.announce(agent, out)
    this.agents.delete(threadId)
    this.finishedAgents.set(threadId, agent.turnId)
    const text = result?.trim() || agent.result?.trim()
    const elapsed = formatDuration(durationMs ?? this.now() - agent.startedAt)
    const tail = text ? `: ${clean(text, MAX_PROGRESS_SNIPPET)}` : ""
    const mark = status === "completed" ? "✓" : status === "ended" ? "•" : "✗"
    this.queueProgress(`${mark} Subagent ${agent.label} ${status} in ${elapsed}${toolCount(agent.tools)}${tail}`, out)
    this.activityChanged()
  }

  /**
   * A parent-side end signal (subAgentActivity, an agent state). Its child's own events may still be
   * on their way (in any order), and the child's turn end is the one that carries the result, so
   * this only records it: it becomes the task's end if the turn ends first (see endTurn).
   */
  private parentEnded(threadId: string, status: string, message: string | undefined): void {
    const agent = this.agents.get(threadId)
    if (!agent) return
    if (message?.trim() && !agent.result) agent.result = message
    agent.parentEnd = status
  }

  /**
   * An event from a subagent's own thread, which the bridge routes here: its turns start and end
   * its task (status, duration, final message), its items only feed the live status.
   */
  noteChildEvent(threadId: string, method: string, params: unknown): LanguageModelV3StreamPart[] {
    const out: LanguageModelV3StreamPart[] = []
    if (!isRecord(params)) return out
    const turn = isRecord(params.turn) ? params.turn : undefined
    const turnId = asString(params.turnId) ?? asString(turn?.id)
    switch (method) {
      case "thread/started": {
        const thread = isRecord(params.thread) ? params.thread : undefined
        const label = thread && (asString(thread.agentNickname) || asString(thread.agentRole) || asString(thread.name))
        if (label) this.learnAgent(threadId, { label })
        return out
      }
      case "turn/started": {
        // A thread runs one turn at a time: a new one means the followed task ended, even if its own
        // end got lost (the bridge follows the newest child turn). It starts a fresh task.
        const known = this.agents.get(threadId)
        if (known?.turnId && turnId && known.turnId !== turnId) this.finishAgent(threadId, known.parentEnd ?? "ended", undefined, out)
        else if (known && turnId) known.turnId = turnId
        this.trackAgent(threadId, turnId)
        return out
      }
      case "turn/completed": {
        const agent = this.agents.get(threadId)
        if (!agent || (agent.turnId && turnId && agent.turnId !== turnId)) return out
        if (turnId) agent.turnId = turnId
        const status = asString(turn?.status) ?? "completed"
        const error = isRecord(turn?.error) ? asString(turn.error.message) : undefined
        // The turn's own final message beats a cached one.
        const items = Array.isArray(turn?.items) ? turn.items.filter(isRecord) : []
        const final = items.filter((item) => item.type === "agentMessage").map((item) => asString(item.text)).filter((text) => text?.trim()).at(-1)
        if (final) agent.result = final
        this.finishAgent(threadId, status === "inProgress" ? "completed" : status, status === "completed" ? undefined : error, out, asNumber(turn?.durationMs))
        return out
      }
      case "item/started":
      case "item/completed":
        break
      default:
        return out
    }
    const item = params.item
    if (!isRecord(item)) return out
    const agent = this.trackAgent(threadId, turnId)
    if (!agent) return out
    if (item.type === "userMessage" && !agent.description && Array.isArray(item.content)) {
      const text = item.content.filter(isRecord).map((part) => (part.type === "text" ? asString(part.text) ?? "" : "")).join(" ")
      if (text.trim()) this.learnAgent(threadId, { description: text })
    }
    if (method === "item/completed" && item.type === "agentMessage") {
      const text = asString(item.text)
      if (text?.trim()) agent.result = text
    }
    const action = method === "item/started" ? childAction(item) : undefined
    if (action) {
      agent.tools += 1
      agent.lastAction = clean(action, MAX_ACTIVITY_ACTION)
    }
    this.announce(agent, out)
    // After its own start line. A subagent managing its own (spawn, wait, ...): the same handling as the root's, so its
    // grandchildren get their task, and its reports are their fallback end.
    if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity") {
      if (method === "item/started") this.handleItemStarted(item, out)
      else this.handleItemCompleted(item, out)
    }
    this.activityChanged()
    return out
  }

  /**
   * The turn ended: Codex subagents are threads that can outlive it, so any still running get a
   * line saying so and leave the live status (this turn no longer follows them).
   */
  endTurn(): LanguageModelV3StreamPart[] {
    const out: LanguageModelV3StreamPart[] = []
    // Commands outlive the turn (Stop doesn't end them either): shown as still running.
    this.backgroundRunningCommands(out)
    if (this.agents.size === 0) return out
    for (const agent of [...this.agents.values()]) {
      if (agent.parentEnd) {
        // Codex said it ended; its own turn end just didn't arrive before ours.
        this.finishAgent(agent.id, agent.parentEnd, undefined, out)
        continue
      }
      this.announce(agent, out)
      this.queueProgress(`• Subagent ${agent.label} still running when the turn ended (after ${formatDuration(this.now() - agent.startedAt)}${toolCount(agent.tools)})`, out)
      this.finishedAgents.set(agent.id, agent.turnId)
    }
    this.agents.clear()
    this.closeOpenBlocks(out)
    this.activityChanged()
    return out
  }

  handle(method: string, params: unknown): LanguageModelV3StreamPart[] {
    if (typeof method !== "string" || !isRecord(params)) return []

    // Warnings may omit threadId (null/undefined) when global.
    if (method === "warning") {
      const pThread = params.threadId
      if (typeof pThread === "string" && pThread !== this.threadId) return []
      const message = asString(params.message)
      if (!message || !message.trim()) return []
      const out: LanguageModelV3StreamPart[] = []
      this.queueProgress(`Warning: ${truncate(oneLine(message), MAX_PROGRESS_SNIPPET)}`, out)
      return out
    }

    if (params.threadId !== this.threadId) return []
    if (this.turnId !== undefined && typeof params.turnId === "string" && params.turnId !== this.turnId) {
      return []
    }

    const out: LanguageModelV3StreamPart[] = []

    switch (method) {
      case "item/started":
        this.handleItemStarted(params.item, out)
        return out
      case "item/completed":
        this.handleItemCompleted(params.item, out)
        return out
      case "item/agentMessage/delta":
      case "item/plan/delta":
        this.handleTextDelta(params, out)
        return out
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.handleReasoningDelta(params, out)
        return out
      case "item/reasoning/summaryPartAdded":
        this.handleReasoningSummaryPartAdded(params, out)
        return out
      case "item/commandExecution/outputDelta":
        this.handleCommandOutputDelta(params)
        return out
      case "item/fileChange/patchUpdated":
        this.handleFileChangePatchUpdated(params)
        return out
      case "item/mcpToolCall/progress":
        this.handleMcpProgress(params, out)
        return out
      case "turn/plan/updated":
        this.handleTurnPlanUpdated(params, out)
        return out
      case "thread/compacted":
        this.queueProgress("Context compacted", out)
        return out
      case "model/rerouted":
        this.handleModelRerouted(params, out)
        return out
      case "error":
        this.handleErrorNotification(params, out)
        return out
      default:
        return out
    }
  }

  /**
   * Commands still running whose tool call has no result yet get one now: what they printed so
   * far, and that they go on in the background (Codex's unified exec keeps them running past a
   * tool call, a turn and Stop). Their tool call then no longer holds the step.
   */
  private backgroundRunningCommands(out: LanguageModelV3StreamPart[]): void {
    for (const id of this.runningCommands.keys()) {
      const tool = this.emittedTools.get(id)
      if (!tool || tool.resolved || this.backgroundCommands.has(id)) continue
      this.backgroundCommands.add(id)
      const sofar = this.commandOutputs.get(id) ?? ""
      this.commandOutputs.delete(id)
      const output = truncate(`${sofar}${sofar && !sofar.endsWith("\n") ? "\n" : ""}${sofar ? "\n" : ""}${BACKGROUND_NOTE}`, MAX_TOOL_RESULT_CHARS)
      this.emitToolResult(id, "bash", { output, status: "background" }, false, out)
    }
  }

  /**
   * A model request of the turn is done, its tool calls returned (Codex reports its usage only
   * then): a command still running went on in the background (unified exec yielded).
   */
  requestDone(): LanguageModelV3StreamPart[] {
    const out: LanguageModelV3StreamPart[] = []
    this.backgroundRunningCommands(out)
    return out
  }

  /** A tool call shown to OpenCode is still waiting for its result. */
  hasOpenTools(): boolean {
    for (const tool of this.emittedTools.values()) if (!tool.resolved) return true
    return false
  }

  /** Fails the tool calls still waiting for their results; results arriving later are dropped. */
  failOpenTools(text: string): LanguageModelV3StreamPart[] {
    const out: LanguageModelV3StreamPart[] = []
    for (const [id, tool] of this.emittedTools) if (!tool.resolved) this.emitToolResult(id, tool.name, text, true, out)
    return out
  }

  /** Closes any open text/reasoning blocks and flushes queued progress lines. */
  finish(): LanguageModelV3StreamPart[] {
    const out: LanguageModelV3StreamPart[] = []
    this.closeOpenBlocks(out)
    return out
  }

  private closeTextAndReasoning(out: LanguageModelV3StreamPart[]): void {
    if (this.openTextId !== null) {
      out.push({ type: "text-end", id: this.openTextId, ...this.phaseMeta(this.openTextId) })
      this.openTextId = null
    }
    if (this.openReasoningId !== null) {
      out.push({ type: "reasoning-end", id: this.openReasoningId })
      this.openReasoningId = null
    }
  }

  private closeOpenBlocks(out: LanguageModelV3StreamPart[]): void {
    this.closeTextAndReasoning(out)
    this.flushProgress(out)
  }

  private ensureText(itemId: string, out: LanguageModelV3StreamPart[]): void {
    if (this.openTextId === itemId) return
    this.closeOpenBlocks(out)
    this.openTextId = itemId
    out.push({ type: "text-start", id: itemId, ...this.phaseMeta(itemId) })
  }

  /**
   * A text part's Codex phase, for OpenCode Desktop's timeline (it reads native.phase to tell
   * commentary from the answer). The bridge files it under the profile's own metadata.
   */
  private phaseMeta(itemId: string): { providerMetadata?: { codexPhase: { phase: string } } } {
    const phase = this.textPhase.get(itemId)
    return phase ? { providerMetadata: { codexPhase: { phase } } } : {}
  }

  private notePhase(rawItem: RecordObj, id: string): void {
    if (rawItem.type === "agentMessage" && typeof rawItem.phase === "string" && rawItem.phase) this.textPhase.set(id, rawItem.phase)
  }

  private ensureReasoning(itemId: string, out: LanguageModelV3StreamPart[]): void {
    if (this.openReasoningId === itemId) return
    this.closeOpenBlocks(out)
    this.openReasoningId = itemId
    out.push({ type: "reasoning-start", id: itemId })
  }

  private queueProgress(line: string, out: LanguageModelV3StreamPart[]): void {
    this.progressQueue.push(line)
    if (this.openTextId === null && this.openReasoningId === null) {
      this.flushProgress(out)
    }
  }

  private flushProgress(out: LanguageModelV3StreamPart[]): void {
    if (this.progressQueue.length === 0) return
    const lines = this.progressQueue
    this.progressQueue = []
    const id = `progress-${++this.syntheticCounter}`
    out.push({ type: "reasoning-start", id })
    out.push({ type: "reasoning-delta", id, delta: `${lines.join("\n")}\n` })
    out.push({ type: "reasoning-end", id })
  }

  private emitToolStart(
    toolCallId: string,
    toolName: string,
    input: unknown,
    title: string,
    out: LanguageModelV3StreamPart[],
  ): void {
    if (this.emittedTools.has(toolCallId)) return
    this.closeOpenBlocks(out)
    const serialized = stringifyInput(input)
    this.emittedTools.set(toolCallId, { name: toolName, resolved: false })
    out.push({
      type: "tool-input-start",
      id: toolCallId,
      toolName,
      providerExecuted: true,
      dynamic: true,
      title,
    })
    out.push({
      type: "tool-input-end",
      id: toolCallId,
    })
    out.push({
      type: "tool-call",
      toolCallId,
      toolName,
      input: serialized,
      providerExecuted: true,
      dynamic: true,
    })
  }

  /** Codex's own sleep tool, as a card ("Wait 20s"). */
  private emitSleepStart(id: string, item: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const ms = asNumber(item.durationMs)
    this.emitToolStart(id, "sleep", ms !== undefined ? { durationMs: ms } : {}, ms !== undefined ? `Wait ${formatDuration(ms)}` : "Wait", out)
  }

  /** Codex's own wait for its subagents (wait_agent), as a card. */
  private emitWaitStart(id: string, item: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.filter((t) => typeof t === "string" && t) : []
    const title = receivers.length ? `Wait for ${receivers.length} Codex subagent${receivers.length === 1 ? "" : "s"}` : "Wait for Codex subagents"
    this.emitToolStart(id, "wait_agent", { agents: receivers.length }, title, out)
  }

  private emitToolResult(
    toolCallId: string,
    fallbackToolName: string,
    result: JSONValue,
    isError: boolean,
    out: LanguageModelV3StreamPart[],
  ): void {
    const entry = this.emittedTools.get(toolCallId)
    if (!entry) return
    if (entry.resolved) return
    entry.resolved = true
    this.closeOpenBlocks(out)
    out.push({
      type: "tool-result",
      toolCallId,
      toolName: entry.name || fallbackToolName,
      result,
      isError,
      providerExecuted: true,
      dynamic: true,
    } as LanguageModelV3StreamPart)
  }

  private handleTextDelta(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const itemId = asString(params.itemId)
    const delta = asString(params.delta)
    if (!itemId || !delta) return
    this.ensureText(itemId, out)
    this.streamedTextIds.add(itemId)
    out.push({ type: "text-delta", id: itemId, delta })
  }

  private handleReasoningDelta(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const itemId = asString(params.itemId)
    const delta = asString(params.delta)
    if (!itemId || !delta) return
    this.ensureReasoning(itemId, out)
    this.streamedReasoningIds.add(itemId)
    out.push({ type: "reasoning-delta", id: itemId, delta })
  }

  private handleReasoningSummaryPartAdded(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const itemId = asString(params.itemId)
    if (!itemId) return
    if (!this.streamedReasoningIds.has(itemId)) return
    this.ensureReasoning(itemId, out)
    out.push({ type: "reasoning-delta", id: itemId, delta: "\n\n" })
  }

  private handleCommandOutputDelta(params: RecordObj): void {
    const itemId = asString(params.itemId)
    const delta = asString(params.delta)
    if (!itemId || !delta) return
    const prev = this.commandOutputs.get(itemId) ?? ""
    if (prev.length >= MAX_TOOL_RESULT_CHARS) return
    const remaining = MAX_TOOL_RESULT_CHARS - prev.length
    this.commandOutputs.set(itemId, prev + delta.slice(0, remaining))
  }

  private handleFileChangePatchUpdated(params: RecordObj): void {
    const itemId = asString(params.itemId)
    if (!itemId) return
    const changes = normalizeFileChanges(params.changes)
    if (changes.length > 0) this.fileChanges.set(itemId, changes)
  }

  private handleMcpProgress(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const itemId = asString(params.itemId)
    const message = asString(params.message)
    if (!message || !message.trim()) return
    const label = (itemId && this.emittedTools.get(itemId)?.name) || "mcp"
    this.queueProgress(`[${label}] ${truncate(oneLine(message), MAX_PROGRESS_SNIPPET)}`, out)
  }

  private handleTurnPlanUpdated(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const rawPlan = Array.isArray(params.plan) ? params.plan : []
    const explanation = asString(params.explanation)
    const todos: Array<{ id: string; content: string; status: "pending" | "in_progress" | "completed"; priority: "medium" }> = []
    for (let i = 0; i < rawPlan.length; i++) {
      const entry = rawPlan[i]
      if (!isRecord(entry)) continue
      const step = asString(entry.step)
      if (!step) continue
      todos.push({
        id: String(i + 1),
        content: step,
        status: mapTodoStatus(entry.status),
        priority: "medium",
      })
    }
    if (todos.length === 0 && !explanation) return

    const id = `plan-${++this.syntheticCounter}`
    const input: RecordObj = { todos, ...(explanation ? { explanation } : {}) }
    const title = explanation ? truncate(oneLine(explanation), MAX_TITLE_CHARS) : "Update plan"
    this.emitToolStart(id, "todowrite", input, title, out)
    this.emitToolResult(
      id,
      "todowrite",
      explanation || `${todos.length} todo${todos.length === 1 ? "" : "s"}`,
      false,
      out,
    )
  }

  private handleModelRerouted(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const fromModel = asString(params.fromModel)
    const toModel = asString(params.toModel)
    if (!toModel) return
    const reason = asString(params.reason)
    const fromPart = fromModel ? ` from ${fromModel}` : ""
    const reasonPart = reason ? ` (${reason})` : ""
    this.queueProgress(`Model rerouted${fromPart} to ${toModel}${reasonPart}`, out)
  }

  private handleErrorNotification(params: RecordObj, out: LanguageModelV3StreamPart[]): void {
    const errObj = isRecord(params.error) ? params.error : {}
    const message = asString(errObj.message) || "Codex error"
    const willRetry = params.willRetry === true
    if (willRetry) {
      this.queueProgress(`Retrying: ${truncate(oneLine(message), MAX_PROGRESS_SNIPPET)}`, out)
      return
    }
    this.closeOpenBlocks(out)
    out.push({ type: "error", error: new Error(redactSecrets(message)) })
  }

  private handleItemStarted(rawItem: unknown, out: LanguageModelV3StreamPart[]): void {
    if (!isRecord(rawItem)) return
    const type = asString(rawItem.type)
    const id = asString(rawItem.id)
    if (!type || !id) return
    // Codex goes on only once every tool call of its last request returned: a command still
    // running then went on in the background (unified exec yields).
    if (MOVED_ON_ITEMS.has(type)) this.backgroundRunningCommands(out)

    switch (type) {
      case "agentMessage":
        this.notePhase(rawItem, id)
        return
      case "userMessage":
      case "hookPrompt":
      case "functionCallOutput":
      case "plan":
      case "reasoning":
        return

      case "sleep":
        // Shown, so a turn spent waiting doesn't look frozen.
        this.emitSleepStart(id, rawItem, out)
        return

      case "commandExecution": {
        const { toolName, title, input } = describeCommandItem(rawItem)
        if (!this.emittedTools.has(id)) this.runningCommands.set(id, title)
        this.emitToolStart(id, toolName, input, title, out)
        return
      }

      case "fileChange": {
        const changes = normalizeFileChanges(rawItem.changes)
        this.fileChanges.set(id, changes)
        const title =
          changes.length === 1 && changes[0].path
            ? truncate(changes[0].path, MAX_TITLE_CHARS)
            : changes.length > 1
              ? `apply_patch (${changes.length} files)`
              : "apply_patch"
        this.emitToolStart(id, "apply_patch", { changes }, title, out)
        return
      }

      case "mcpToolCall": {
        const server = asString(rawItem.server) ?? ""
        const tool = asString(rawItem.tool) ?? ""
        const toolName = server && tool ? `${server}_${tool}` : tool || server || "mcp_tool"
        const title = server && tool ? `${server}/${tool}` : toolName
        this.emitToolStart(id, toolName, rawItem.arguments ?? {}, title, out)
        return
      }

      case "dynamicToolCall": {
        const namespace = asString(rawItem.namespace)
        const tool = asString(rawItem.tool) ?? "dynamic_tool"
        const toolName = namespace ? `${namespace}.${tool}` : tool
        this.emitToolStart(id, toolName, rawItem.arguments ?? {}, toolName, out)
        return
      }

      case "webSearch": {
        const query = asString(rawItem.query) ?? ""
        const action = isRecord(rawItem.action) ? rawItem.action : undefined
        const actionQuery = action ? asString(action.query) : undefined
        const actionUrl = action ? asString(action.url) : undefined
        const effectiveQuery = query || actionQuery || ""
        const title = truncate(oneLine(effectiveQuery || actionUrl || "websearch"), MAX_TITLE_CHARS)
        this.emitToolStart(
          id,
          "websearch",
          { query: effectiveQuery, ...(action ? { action } : {}) },
          title,
          out,
        )
        return
      }

      case "imageView": {
        const path = asString(rawItem.path) ?? ""
        this.emitToolStart(id, "read", { filePath: path }, truncate(path || "imageView", MAX_TITLE_CHARS), out)
        return
      }

      case "imageGeneration": {
        const prompt = asString(rawItem.revisedPrompt) ?? ""
        this.emitToolStart(
          id,
          "image_generation",
          { ...(prompt ? { prompt } : {}) },
          truncate(oneLine(prompt) || "image_generation", MAX_TITLE_CHARS),
          out,
        )
        return
      }

      case "collabAgentToolCall":
        // Agent management calls (spawnAgent, sendInput, ...) aren't chat lines; the agents they
        // start and finish are. A wait is shown: the turn spends its time in it (and Codex may wait
        // for agents it doesn't have, such as OpenCode subagents).
        if (asString(rawItem.tool) === "wait") this.emitWaitStart(id, rawItem, out)
        // A spawn's prompt and model are kept for the agent's start line.
        if (asString(rawItem.tool) === "spawnAgent") {
          const details = { description: asString(rawItem.prompt), model: asString(rawItem.model) }
          this.spawnDetails.set(id, details)
          if (Array.isArray(rawItem.receiverThreadIds)) {
            for (const threadId of rawItem.receiverThreadIds) if (typeof threadId === "string" && threadId) this.learnAgent(threadId, details)
          }
        }
        return

      case "subAgentActivity":
        this.emitSubAgentActivity(id, rawItem, out)
        return

      case "contextCompaction":
        // Shown as soon as it starts, so a long compaction doesn't look frozen.
        if (!this.seenItemIds.has(id)) {
          this.seenItemIds.add(id)
          this.queueProgress("Compacting context…", out)
        }
        return

      case "enteredReviewMode":
        if (!this.seenItemIds.has(id)) {
          this.seenItemIds.add(id)
          const review = asString(rawItem.review)
          const detail = review ? `: ${truncate(oneLine(review), MAX_PROGRESS_SNIPPET)}` : ""
          this.queueProgress(`Entered review mode${detail}`, out)
        }
        return

      case "exitedReviewMode":
        if (!this.seenItemIds.has(id)) {
          this.seenItemIds.add(id)
          const review = asString(rawItem.review)
          const detail = review ? `: ${truncate(oneLine(review), MAX_PROGRESS_SNIPPET)}` : ""
          this.queueProgress(`Exited review mode${detail}`, out)
        }
        return

      case "error":
        this.emitErrorItem(id, rawItem, out)
        return
    }
  }

  private handleItemCompleted(rawItem: unknown, out: LanguageModelV3StreamPart[]): void {
    if (!isRecord(rawItem)) return
    const type = asString(rawItem.type)
    const id = asString(rawItem.id)
    if (!type || !id) return

    switch (type) {
      case "userMessage":
      case "hookPrompt":
      case "functionCallOutput":
        return

      case "sleep": {
        this.emitSleepStart(id, rawItem, out)
        const waited = elapsedMs(rawItem) ?? asNumber(rawItem.durationMs)
        this.emitToolResult(id, "sleep", waited !== undefined ? `Waited ${formatDuration(waited)}.` : "Waited.", false, out)
        return
      }

      case "agentMessage":
      case "plan": {
        this.notePhase(rawItem, id)
        const text = asString(rawItem.text) ?? ""
        if (this.streamedTextIds.has(id)) {
          if (this.openTextId === id) {
            this.closeOpenBlocks(out)
          }
        } else if (text.length > 0) {
          this.ensureText(id, out)
          this.streamedTextIds.add(id)
          out.push({ type: "text-delta", id, delta: text })
          this.closeOpenBlocks(out)
        } else if (this.openTextId === id) {
          this.closeOpenBlocks(out)
        }
        return
      }

      case "reasoning": {
        if (this.streamedReasoningIds.has(id)) {
          if (this.openReasoningId === id) {
            this.closeOpenBlocks(out)
          }
          return
        }
        const summaryParts = Array.isArray(rawItem.summary)
          ? rawItem.summary.filter((s): s is string => typeof s === "string" && s.length > 0)
          : []
        const contentParts = Array.isArray(rawItem.content)
          ? rawItem.content.filter((s): s is string => typeof s === "string" && s.length > 0)
          : []
        const combined = [...summaryParts, ...contentParts].join("\n\n")
        if (combined.length > 0) {
          this.ensureReasoning(id, out)
          this.streamedReasoningIds.add(id)
          out.push({ type: "reasoning-delta", id, delta: combined })
          this.closeOpenBlocks(out)
        } else if (this.openReasoningId === id) {
          this.closeOpenBlocks(out)
        }
        return
      }

      case "commandExecution": {
        if (!this.emittedTools.has(id)) {
          const { toolName, title, input } = describeCommandItem(rawItem)
          this.emitToolStart(id, toolName, input, title, out)
        }
        const status = asString(rawItem.status) ?? "completed"
        const exitCode = asNumber(rawItem.exitCode)
        const durationMs = asNumber(rawItem.durationMs)
        const title = this.runningCommands.get(id)
        this.runningCommands.delete(id)
        if (this.backgroundCommands.delete(id)) {
          // Its tool call already says it went on in the background: a line says how it ended.
          this.commandOutputs.delete(id)
          const failed = status === "failed" || (exitCode !== undefined && exitCode !== 0)
          const how = status === "declined" ? "was declined" : `${failed ? "failed" : "finished"}${exitCode !== undefined ? ` (exit ${exitCode})` : ""}`
          const after = durationMs !== undefined ? ` after ${formatDuration(durationMs)}` : ""
          this.queueProgress(`${failed ? "✗" : "✓"} Background command ${title ?? "command"} ${how}${after}`, out)
          return
        }
        const buffered = this.commandOutputs.get(id) ?? ""
        this.commandOutputs.delete(id)
        const aggregated = asString(rawItem.aggregatedOutput)
        const rawOutput = aggregated && aggregated.length > 0 ? aggregated : buffered
        const isError =
          status === "failed" ||
          status === "declined" ||
          (exitCode !== undefined && exitCode !== 0)
        const output =
          truncate(rawOutput, MAX_TOOL_RESULT_CHARS) ||
          (status === "declined" ? "Declined" : status === "failed" ? "Command failed" : "")
        const result: Record<string, JSONValue> = {
          output,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(status === "declined" ? { status } : {}),
        }
        this.emitToolResult(id, "bash", result, isError, out)
        return
      }

      case "fileChange": {
        const incoming = normalizeFileChanges(rawItem.changes)
        const stored = this.fileChanges.get(id) ?? []
        const changes = incoming.length > 0 ? incoming : stored
        this.fileChanges.delete(id)
        if (!this.emittedTools.has(id)) {
          const title =
            changes.length === 1 && changes[0].path
              ? truncate(changes[0].path, MAX_TITLE_CHARS)
              : changes.length > 1
                ? `apply_patch (${changes.length} files)`
                : "apply_patch"
          this.emitToolStart(id, "apply_patch", { changes }, title, out)
        }
        const status = asString(rawItem.status) ?? "completed"
        const isError = status === "failed" || status === "declined"
        const diffSummary = changes
          .map((c) => (c.diff ? `--- ${c.path} (${c.kind.type})\n${c.diff}` : `${c.kind.type}: ${c.path}`))
          .join("\n")
        const result: Record<string, JSONValue> = {
          status,
          files: changes.map((c) => c.path),
          ...(diffSummary ? { diff: truncate(diffSummary, MAX_TOOL_RESULT_CHARS) } : {}),
        }
        this.emitToolResult(id, "apply_patch", result, isError, out)
        return
      }

      case "mcpToolCall": {
        const server = asString(rawItem.server) ?? ""
        const tool = asString(rawItem.tool) ?? ""
        const toolName = server && tool ? `${server}_${tool}` : tool || server || "mcp_tool"
        if (!this.emittedTools.has(id)) {
          const title = server && tool ? `${server}/${tool}` : toolName
          this.emitToolStart(id, toolName, rawItem.arguments ?? {}, title, out)
        }
        const status = asString(rawItem.status) ?? "completed"
        const errObj = isRecord(rawItem.error) ? rawItem.error : null
        const errMsg = errObj ? asString(errObj.message) : undefined
        const isError = status === "failed" || errObj !== null
        let text = ""
        if (errMsg) {
          text = errMsg
        } else if (isRecord(rawItem.result)) {
          text = mcpContentToText(rawItem.result.content)
          if (!text && rawItem.result.structuredContent !== null && rawItem.result.structuredContent !== undefined) {
            text = stringifyInput(rawItem.result.structuredContent)
          }
        }
        const finalText = truncate(text, MAX_TOOL_RESULT_CHARS) || (isError ? "MCP tool call failed" : "(empty)")
        this.emitToolResult(id, toolName, finalText, isError, out)
        return
      }

      case "dynamicToolCall": {
        const namespace = asString(rawItem.namespace)
        const tool = asString(rawItem.tool) ?? "dynamic_tool"
        const toolName = namespace ? `${namespace}.${tool}` : tool
        if (!this.emittedTools.has(id)) {
          this.emitToolStart(id, toolName, rawItem.arguments ?? {}, toolName, out)
        }
        const status = asString(rawItem.status) ?? "completed"
        const isError = status === "failed" || rawItem.success === false
        const text = dynamicContentToText(rawItem.contentItems)
        const finalText = truncate(text, MAX_TOOL_RESULT_CHARS) || (isError ? "Dynamic tool failed" : "(empty)")
        this.emitToolResult(id, toolName, finalText, isError, out)
        return
      }

      case "webSearch": {
        const query = asString(rawItem.query) ?? ""
        const action = isRecord(rawItem.action) ? rawItem.action : undefined
        const actionQuery = action ? asString(action.query) : undefined
        const actionUrl = action ? asString(action.url) : undefined
        const effectiveQuery = query || actionQuery || ""
        if (!this.emittedTools.has(id)) {
          const title = truncate(oneLine(effectiveQuery || actionUrl || "websearch"), MAX_TITLE_CHARS)
          this.emitToolStart(
            id,
            "websearch",
            { query: effectiveQuery, ...(action ? { action } : {}) },
            title,
            out,
          )
        }
        let result: JSONValue
        if (Array.isArray(rawItem.results) && rawItem.results.length > 0) {
          result = truncate(stringifyInput(rawItem.results), MAX_TOOL_RESULT_CHARS)
        } else {
          result = effectiveQuery ? `Searched: ${effectiveQuery}` : actionUrl ? `Opened: ${actionUrl}` : "Completed"
        }
        this.emitToolResult(id, "websearch", result, false, out)
        return
      }

      case "imageView": {
        const path = asString(rawItem.path) ?? ""
        if (!this.emittedTools.has(id)) {
          this.emitToolStart(id, "read", { filePath: path }, truncate(path || "imageView", MAX_TITLE_CHARS), out)
        }
        this.emitToolResult(id, "read", path || "Viewed image", false, out)
        return
      }

      case "imageGeneration": {
        const prompt = asString(rawItem.revisedPrompt) ?? ""
        if (!this.emittedTools.has(id)) {
          this.emitToolStart(
            id,
            "image_generation",
            { ...(prompt ? { prompt } : {}) },
            truncate(oneLine(prompt) || "image_generation", MAX_TITLE_CHARS),
            out,
          )
        }
        const status = asString(rawItem.status) ?? "completed"
        const failure = isRecord(rawItem.failure) ? rawItem.failure : null
        const isError = status === "failed" || failure !== null
        const savedPath = asString(rawItem.savedPath)
        const failureMsg = failure ? asString(failure.message) : undefined
        const result =
          (isError ? failureMsg || "Image generation failed" : savedPath || prompt || status) || "Image generated"
        this.emitToolResult(id, "image_generation", result, isError, out)
        return
      }

      case "collabAgentToolCall": {
        const tool = asString(rawItem.tool) ?? "agent"
        const status = asString(rawItem.status) ?? "completed"
        const spawned = this.spawnDetails.get(id)
        const prompt = asString(rawItem.prompt) ?? spawned?.description
        const model = asString(rawItem.model) ?? spawned?.model
        const receivers = Array.isArray(rawItem.receiverThreadIds)
          ? rawItem.receiverThreadIds.filter((t): t is string => typeof t === "string" && t.length > 0)
          : []
        if (tool === "wait") {
          this.emitWaitStart(id, rawItem, out)
          const states = isRecord(rawItem.agentsStates) ? Object.values(rawItem.agentsStates).filter(isRecord) : []
          const waited = elapsedMs(rawItem)
          const time = waited !== undefined ? ` after ${formatDuration(waited)}` : ""
          const ended = states.filter((state) => FINISHED_AGENT_STATES.has(asString(state.status) ?? "")).length
          const text = receivers.length === 0 && states.length === 0
            ? `No Codex subagent was running; stopped waiting${time}.`
            : ended > 0 ? `${ended} Codex subagent${ended === 1 ? "" : "s"} finished${time}.` : `Still running; stopped waiting${time}.`
          this.emitToolResult(id, "wait_agent", text, status === "failed", out)
        }
        if (tool === "spawnAgent") {
          this.spawnDetails.delete(id)
          if (status === "failed" && receivers.length === 0 && !this.seenItemIds.has(id)) {
            this.seenItemIds.add(id)
            this.queueProgress(`✗ Subagent couldn't start${prompt ? `: ${clean(prompt, MAX_PROGRESS_SNIPPET)}` : ""}`, out)
          }
          for (const threadId of receivers) {
            this.learnAgent(threadId, { description: prompt, model })
            const agent = this.trackAgent(threadId)
            if (agent) this.announce(agent, out)
          }
        }
        // wait / closeAgent / ... may report agents' states: a final one ends a task (see parentEnded).
        if (isRecord(rawItem.agentsStates)) {
          for (const [threadId, state] of Object.entries(rawItem.agentsStates)) {
            if (!isRecord(state)) continue
            const agentStatus = asString(state.status)
            if (agentStatus && FINISHED_AGENT_STATES.has(agentStatus)) {
              this.parentEnded(threadId, agentStatus === "errored" ? "failed" : agentStatus, asString(state.message))
            }
          }
        }
        return
      }

      case "subAgentActivity":
        this.emitSubAgentActivity(id, rawItem, out)
        return

      case "contextCompaction":
        if (!this.seenItemIds.has(`${id}:done`)) {
          this.seenItemIds.add(id)
          this.seenItemIds.add(`${id}:done`)
          this.queueProgress("Context compacted", out)
        }
        return

      case "enteredReviewMode":
        if (!this.seenItemIds.has(id)) {
          this.seenItemIds.add(id)
          const review = asString(rawItem.review)
          const detail = review ? `: ${truncate(oneLine(review), MAX_PROGRESS_SNIPPET)}` : ""
          this.queueProgress(`Entered review mode${detail}`, out)
        }
        return

      case "exitedReviewMode":
        if (!this.seenItemIds.has(id)) {
          this.seenItemIds.add(id)
          const review = asString(rawItem.review)
          const detail = review ? `: ${truncate(oneLine(review), MAX_PROGRESS_SNIPPET)}` : ""
          this.queueProgress(`Exited review mode${detail}`, out)
        }
        return

      case "error":
        this.emitErrorItem(id, rawItem, out)
        return
    }
  }

  private emitSubAgentActivity(id: string, rawItem: RecordObj, out: LanguageModelV3StreamPart[]): void {
    if (this.seenItemIds.has(id)) return
    this.seenItemIds.add(id)
    const kind = asString(rawItem.kind)
    const threadId = asString(rawItem.agentThreadId)
    if (!threadId) return
    this.learnAgent(threadId, { label: agentName(asString(rawItem.agentPath)), model: asString(rawItem.model) })
    switch (kind) {
      case "started":
        this.trackAgent(threadId)
        return
      case "completed":
      case "interrupted":
        this.parentEnded(threadId, kind, undefined)
        return
      default:
        // "interacted" and anything newer: nothing to show.
        return
    }
  }

  private emitErrorItem(id: string, rawItem: RecordObj, out: LanguageModelV3StreamPart[]): void {
    if (this.seenItemIds.has(id)) return
    this.seenItemIds.add(id)
    const errObj = isRecord(rawItem.error) ? rawItem.error : null
    const message = asString(rawItem.message) || (errObj && asString(errObj.message)) || "Codex error"
    this.closeOpenBlocks(out)
    out.push({ type: "error", error: new Error(message) })
  }
}
