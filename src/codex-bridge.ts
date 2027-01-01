import { createHash, randomUUID } from "node:crypto"
import type {
  LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Content, LanguageModelV3StreamPart,
  LanguageModelV3Usage, LanguageModelV3ToolResultOutput, SharedV3ProviderMetadata,
} from "@ai-sdk/provider"
import { AppServerError, type AppServerClient } from "./app-server-client.js"
import { approvalFor, approvalReply, isApproval, record, type ApprovalInput, type ApprovalMethod, type Decision } from "./approvals.js"
import { AttachmentStore, textInput, type UserMessage } from "./attachments.js"
import type { UsageSummary } from "./usage.js"
import { resetText } from "./usage-format.js"
import { redactSecrets } from "./debug-stream.js"
import {
  buildHandoff, checkpointSummary, summaryKey, checkpointToCompact, compactionCoverage, compactionDigest, endsWithOwnToolResults, isLocalAssistant, isWakeText, needsSessionHistory,
  foldedTail, keptTailFromPrompts, parseSideQuestion, promptHistory, restoreMessageIds, sessionHistory, WAKE_TEXT, storedHandoff, type HistoryMessage, type RecordedPrompt,
} from "./handoff.js"
import type { RequestId, ThreadItem, ThreadStartResponse, ThreadTokenUsage, TurnInfo, UserInput } from "./protocol.js"
import { mcpQuestions, nativeQuestions } from "./question-bridge.js"
import type { ApprovalMode, ProfileInfo, ResolveProfilesOptions } from "./registry.js"
import { modePolicy, turnSandbox } from "./sandbox.js"
import type { ServerLease, ServerManager } from "./server-manager.js"
import { ThreadStore, threadNamed, type StoredThread } from "./thread-store.js"
import {
  availableTools, relayNeedsGrant, resultFromPrompt, snapshotTools, storedToolResults, TOOL_NAMESPACE, TOOL_RESULT_LOST, TOOL_TIMEOUT_MS,
  TOOL_NEEDS_TURN, TOOL_UNAVAILABLE, toolFailure, toolResponse, transcriptToolResults,
} from "./tool-relay.js"
import { SESSION_SPAWN_TOOL, sessionLinkNote } from "./session-link.js"
import { agentName, childAction, clean, formatDuration, MAX_ACTIVITY_ACTION, TurnTranslator, type SubagentActivity } from "./turn-translator.js"

const THREAD_IDLE_MS = 30 * 60_000
const INTERRUPT_TIMEOUT_MS = 10_000
/** Compacting a long thread can take minutes. */
const COMPACTION_TIMEOUT_MS = 10 * 60_000
const NATIVE_TOOL_LOST = "Codex didn't report the end of this tool in time, so its result isn't shown here. It may still be running in Codex."
/** How long Codex has to confirm it stopped a compaction past its deadline. */
const COMPACTION_STOP_MS = 30_000
const COMPACTION_NOT_SENT = "The compaction was stopped before it started."
const COMPACTION_HELD = "Codex didn't stop a compaction of this chat's Codex thread that ran out of time, so the thread can't " +
  "take messages until it ends. Reset the chat to go on in a new thread."
const DEAD_TURN_TOOL_RESULT = "Codex's turn ended while OpenCode was running its tool, so the result wasn't passed on. Send a message to continue."
const MAX_BUFFERED_TOOL_STEP = 4 * 1024 * 1024
/** How long a continuation reads OpenCode's session for tool results its request lacks. */
const HISTORY_READ_MS = 5_000
/** How long a steered message waits for the step's native tools before its hand-over is dropped. */
const HANDOVER_WAIT_MS = 30_000
/** A turn with no Codex event for this long gets a notice in its reply (nothing is stopped for silence). */
const SILENCE_NOTICE_MS = 10 * 60_000
/** How often a chat's running commands are checked against Codex's list of background terminals. */
const COMMAND_CHECK_MS = 60_000
/** A command this new may not be in Codex's list yet: a check leaves it alone. */
const COMMAND_GRACE_MS = 5_000

/** A command running in a chat's Codex thread (a unified exec process; live status, never stored). */
export interface CommandActivity {
  readonly id: string
  readonly kind: "command"
  label: string
  description?: string
  /** The subagent running it (absent for the chat's own thread). */
  agent?: string
  readonly startedAt: number
  tools: number
  /** When it last printed anything (absent while it is printing). */
  quietSince?: number
}
export type Activity = SubagentActivity | CommandActivity

interface WatchedCommand {
  readonly itemId: string
  processId?: string
  label: string
  readonly startedAt: number
  lastOutputAt: number
  /** The end of its output so far (bounded), for the note its end gets. */
  output: string
  /** Still running when its thread's turn ended: Codex won't see its end by itself. */
  outlived?: boolean
  /** The user stopped it (Running now's Stop): its end needs no note. */
  stopping?: boolean
  /** Not a command: the watched thread's own subagent, still at work after the turn that started it. */
  subagent?: WatchedAgent
}

interface WatchedAgent {
  /** The child turn doing the task, once known. */
  turnId?: string
  /** The turn that turn belongs to, as Codex says. */
  rootTurnId?: string
  description?: string
  tools: number
  lastAction?: string
  /** Its approval requests waiting for the user: OpenCode asks for them without a turn too. */
  readonly approvals: Map<RequestId, PendingApproval>
  /** Its commands and file changes under way, which an approval request refers to. */
  readonly approvalItems: Map<string, ThreadItem>
  /** The OpenCode agent of the turn that started it: its permission rules apply. */
  readonly permissionsOf?: string
}

interface PendingApproval {
  readonly approvalId: string
  readonly threadId: string
  readonly method: ApprovalMethod
  readonly params: Record<string, unknown>
  /** Where it is kept: its turn's, or its subagent's once the subagent outlives the turn. */
  owner: Map<RequestId, PendingApproval>
}

/** The item a watch keeps its thread's subagent under (never a Codex item ID). */
const AGENT_ITEM = "\0agent"

/** Codex answered with an error, other than being too busy to answer now. */
const refused = (error: unknown) => error instanceof AppServerError && error.code !== undefined && error.code !== SERVER_OVERLOADED
const SERVER_OVERLOADED = -32001

/** How long more command ends are awaited before the chat is woken, so one wake covers them. */
const WAKE_DELAY_MS = 3_000
/** When a wake that failed is tried again (once). */
const WAKE_RETRY_MS = 30_000
/** How often a chat is woken for one note at most (a first try and one retry). */
const MAX_WAKE_REQUESTS = 2
/** How much of a finished command's output its note carries, and how many commands one note lists. */
const MAX_WAKE_OUTPUT = 2_000
const MAX_WAKE_COMMANDS = 10

/** A command or subagent that ended after its turn, as its note tells Codex. */
export interface FinishedCommand {
  readonly label: string
  /** The subagent that ran it. */
  readonly agent?: string
  readonly exitCode?: number | null
  /** A command's last output, or a subagent's final message. */
  readonly output: string
  /** A subagent's end instead of a command's. */
  readonly subagent?: "completed" | "failed"
}

/** A chat's note about commands that ended, waiting for a turn to carry it (see queueWake). */
interface PendingWake {
  readonly profileId: string
  readonly sessionId: string
  finished: FinishedCommand[]
  /** Commands left out of the note (beyond MAX_WAKE_COMMANDS). */
  more: number
  timer?: ReturnType<typeof setTimeout>
  /** The chat was asked to wake and hasn't delivered the wake yet. */
  requested: boolean
  requests: number
}

function tail(text: string, limit = MAX_WAKE_OUTPUT): string {
  return text.length > limit ? `…${text.slice(-(limit - 1))}` : text
}

/**
 * The chat's OpenCode session and what "session" means there, for a thread that has the session
 * tools (Codex's own subagent tools are something else).
 */
export function sessionNote(sessionID: string | undefined, toolNames: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!sessionID || !toolNames || !Object.values(toolNames).includes(SESSION_SPAWN_TOOL)) return undefined
  return sessionLinkNote(sessionID, (name) => `${TOOL_NAMESPACE}.${name}`, CODEX_SESSION_LINK_NOTE)
}

/**
 * Timers belong to OpenCode: Codex's own are its `automations` app, whose cloud runs can't reach the
 * chat or local files, and a sleep that keeps its turn open. Told to a thread that has OpenCode's
 * `execute` tool.
 */
export function timerNote(sessionID: string | undefined, toolNames: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!sessionID || !toolNames || !Object.values(toolNames).includes("execute")) return undefined
  return "To do something later or on a schedule (a reminder, a wake-up to check on work, a recurring job), use OpenCode's automation tools, " +
    "not the `automations` tools of Codex's own apps (`codex_apps`, `automations_create`): those run in the cloud and can't reach this chat or local files. " +
    `Call the \`${TOOL_NAMESPACE}.execute\` tool with search({ query: "automation" }) to find OpenCode's. OpenCode runs them and wakes this chat even when Codex isn't running. ` +
    "Use Codex's cloud automations only when the user asks for a cloud schedule. " +
    "A command or subagent you leave running wakes this chat when it ends, so it needs no timer: end your turn instead of sleeping until then."
}

/** What this plugin adds to a thread's developer instructions, if anything. */
function threadNote(sessionID: string | undefined, toolNames: Readonly<Record<string, string>> | undefined): string | undefined {
  return [sessionNote(sessionID, toolNames), timerNote(sessionID, toolNames)].filter(Boolean).join("\n\n") || undefined
}

/** What Codex's own multi-agent tools are, next to OpenCode sessions. */
export const CODEX_SESSION_LINK_NOTE =
  "Codex's own spawn_agent, send_input and wait_agent run Codex subagents inside this chat; they don't start or reach OpenCode sessions."

/** What Codex is told about commands and subagents that ended after their turn: one short note. */
export function wakeNote(finished: readonly FinishedCommand[], more = 0): string {
  const count = finished.length + more
  const agents = finished.filter((item) => item.subagent).length
  const [one, many] = !agents ? ["a background command", "background commands"]
    : agents === finished.length ? ["a subagent", "subagents"] : ["", "background commands and subagents"]
  const lines = finished.map((command) => {
    const who = command.agent ? ` (run by subagent ${command.agent})` : ""
    const end = typeof command.exitCode === "number" ? `exited with code ${command.exitCode}` : "ended"
    const output = command.output.trim()
    const fence = "`".repeat(Math.max(3, ...[...output.matchAll(/`+/g)].map((match) => match[0].length + 1)))
    if (command.subagent) {
      return `- Subagent ${command.label} ${command.subagent === "failed" ? "failed" : "finished"}.${output ? `\nIts last message:\n${fence}\n${output}\n${fence}` : " It left no message."}`
    }
    return `- \`${command.label}\`${who} ${end}.${output ? `\nLast output:\n${fence}\n${output}\n${fence}` : " No output."}`
  })
  return `[OpenCode: ${count === 1 ? `${one} you started has` : `${count} ${many} you started have`} finished.]\n\n` +
    `${lines.join("\n\n")}${more ? `\n\n(${more} more not listed.)` : ""}\n\nReport the result to the user, or continue the task if it needs more work.`
}

/**
 * The commands running in one Codex thread of a chat, and the thread's subagent itself once it
 * outlives the turn that started it. While any runs, the watch holds a lease on the app-server: its
 * idle stop would kill them (an app-server's exit ends its processes).
 */
interface CommandWatch {
  readonly key: string
  /** "<profile>|<session>", as the live status. */
  readonly chatKey: string
  readonly profileId: string
  readonly sessionId: string
  readonly client: AppServerClient
  readonly threadId: string
  /** The thread's turn is running: a command that ends meanwhile is that turn's to report. */
  turnRunning: boolean
  /** Its commands' ends wake the chat (not after Reset: the chat's thread is another). */
  wake: boolean
  /** The subagent whose thread this is (absent for the chat's own thread). */
  agent?: string
  readonly items: Map<string, WatchedCommand>
  lease?: ServerLease
  timer?: ReturnType<typeof setTimeout>
}

/** The command a shell wrapper runs (`"…pwsh.exe" -Command '…'`, `bash -lc "…"`), else the line. */
export function shellBody(command: string): string {
  const match = /^\s*("[^"]*"|\S+)\s+(?:-NoProfile\s+|-NoLogo\s+)*(?:-Command|-c|-lc|\/c)\s+(['"])([\s\S]*)\2\s*$/i.exec(command)
  return match && /(?:^|[\\/"])(?:pwsh|powershell|bash|zsh|sh|cmd)(?:\.exe)?"?$/i.test(match[1]) ? match[3] : command
}

/** How long a side question (/btw) may take before the chat stops waiting for it. */
const SIDE_QUESTION_MS = 180_000
const SIDE_USAGE = "Ask with /btw followed by your question. Codex answers it beside the conversation, without interrupting its work."
const SIDE_NO_THREAD = "This chat has no Codex conversation yet, so there's nothing to ask about. Send it as a normal message."
const SIDE_TOOL = "Codex wanted to use a tool to answer this side question. Send it as a normal message, or ask it differently."
/** Side answers remembered per chat (sent with "send now", shown once). */
const MAX_SIDE_ANSWERS = 64
/** How long a turn's end waits for side answers asked in it before saying they're late. */
const SIDE_WAIT_MS = 20_000
const SIDE_LATE = "Codex hasn't answered this side question yet. Ask again in a moment."

/** A side question as Codex gets it (`thread/sample`: one answer from the thread's context, never added to it). */
function sidePrompt(question: string, idle?: { commands: readonly SideCommand[]; now: number }): string {
  const asked = idle ? "The user asks this on the side; you aren't working on anything right now" : "The user asks this on the side while you work"
  return `${question}\n\n(${asked}. Answer briefly in plain text from what you already know; ` +
    `don't call tools. This exchange is not added to the conversation.)${idle ? sideCommands(idle.commands, idle.now) : ""}`
}

/** A command still running in a chat, as an idle side question tells Codex about it. */
export interface SideCommand {
  readonly label: string
  readonly agent?: string
  readonly startedAt: number
  readonly lastOutputAt: number
  readonly output: string
  /** A subagent at work, not a command. */
  readonly subagent?: boolean
}

const SIDE_OUTPUT_CHARS = 600

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`
}

/**
 * The commands an idle side question lists. A sample of an idle thread doesn't know they still run
 * and guesses they ended (Codex 0.177.3).
 */
function sideCommands(commands: readonly SideCommand[], now: number): string {
  if (!commands.length) return "\n\nNo command you started is running now."
  const lines = commands.slice(0, 10).map((command) => {
    const output = command.output.trim().slice(-SIDE_OUTPUT_CHARS)
    if (command.subagent) return `- Subagent ${command.label}: working for ${ago(now - command.startedAt)}${output ? `. Its latest message:\n${output}` : ""}`
    return `- \`${command.label}\`${command.agent ? ` (subagent ${command.agent})` : ""}: running for ${ago(now - command.startedAt)}, ` +
      `last output ${ago(now - command.lastOutputAt)} ago${output ? `. Its output ends with:\n${output}` : ""}`
  })
  const more = commands.length > 10 ? `\n- and ${commands.length - 10} more` : ""
  const what = commands.some((command) => command.subagent) ? "Commands and subagents" : "Commands"
  return `\n\n${what} you started that are still running now (they have not finished):\n${lines.join("\n")}${more}`
}

/** A side answer shown inside a reply, with its question (it isn't right below the question there). */
function sideAnswerText(question: string, answer: string): string {
  const quoted = question.replace(/\s+/g, " ").trim()
  return `/btw ${quoted.length > 200 ? `${quoted.slice(0, 199)}…` : quoted}\n\n${answer}`
}

/** The text of a user message, for /btw. */
function messageText(message: UserMessage | undefined): string {
  return message?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? ""
}

/** thread/sample errors meaning the sampled turn is no longer the one to use: ask again for the latest. */
function sampleStale(error: unknown): boolean {
  return error instanceof AppServerError && /latest finished turn|must be idle|loaded source|expected.*turn/i.test(error.message)
}

interface SideAnswer {
  readonly question: string
  readonly answer: Promise<string>
  shown: boolean
}

/** The notice a silent turn's reply gets: what still runs and how to get Codex back. Nothing was stopped. */
export function silenceNotice(silentMs: number, commands: readonly { label: string; lastOutputAt: number }[], now = Date.now()): string {
  const running = commands.slice(0, 3).map((command) => `\`${command.label}\` (no output for ${formatDuration(now - command.lastOutputAt)})`)
  const what = running.length ? ` Still running: ${running.join(", ")}${commands.length > 3 ? ` and ${commands.length - 3} more` : ""}.` : ""
  return `No output from Codex for ${formatDuration(silentMs)}. It isn't stopped.${what} To ask how it's going without ` +
    "interrupting, send /btw and your question. Stop ends this answer and leaves commands running; Running now in the Codex " +
    "popover can stop a command."
}

/** Why the commands Codex ran for a chat were stopped (its app-server ended), as the chat's next reply says. */
export type StopCause = "removed" | "replaced" | "reload" | "hung" | "exited"

const STOP_CAUSES: Record<StopCause, string> = {
  removed: "its Codex profile was removed",
  replaced: "the profile's Codex folder or the Codex program changed, which restarted Codex",
  reload: "OpenCode closed or reloaded the Codex plugin",
  hung: "Codex stopped responding and was restarted",
  exited: "Codex stopped unexpectedly",
}

/** A command (its line) or a subagent Codex was running when it was stopped. */
export type StoppedWork = string | { readonly subagent: string }

function stoppedLabel(work: StoppedWork): string {
  return typeof work === "string" ? work : `subagent ${work.subagent}`
}

/** The notice a chat's next reply opens with when its running commands were stopped. Never sent to Codex. */
export function stoppedCommandsNotice(commands: readonly StoppedWork[], cause: StopCause): string {
  const listed = commands.slice(0, 5).map((command) => typeof command === "string" ? `\`${command}\`` : stoppedLabel(command)).join(", ")
  const more = commands.length > 5 ? ` and ${commands.length - 5} more` : ""
  const agents = commands.filter((command) => typeof command !== "string").length
  const [one, many] = !agents ? ["a command", "commands"] : agents === commands.length ? ["a subagent", "subagents"] : ["", "commands and subagents"]
  return `Stopped ${commands.length === 1 ? one : `${commands.length} ${many}`} Codex was running, because ${STOP_CAUSES[cause]}: ` +
    `${listed}${more}. Ask Codex to start ${commands.length === 1 ? "it" : "them"} again if needed.`
}

function commandLabel(command: unknown): string {
  const text = typeof command === "string" ? redactSecrets(shellBody(command)).replace(/\s+/g, " ").trim() : ""
  return text.length > 120 ? `${text.slice(0, 119)}…` : text || "command"
}

type Part = LanguageModelV3StreamPart
type Finish = Extract<Part, { type: "finish" }>

/** Text that shows as nothing, though OpenCode counts it as visible output (see quietStop). */
export const QUIET_TEXT = "\u200B"

/** OpenCode's own message after a step that showed nothing (see quietStop): it tells a working Codex nothing. Only its exact words: a user may quote them. */
const isEmptyStepNudge = (message: LanguageModelV3CallOptions["prompt"][number]) => message.role === "user" &&
  messageText(message).trim() === "Your previous response had no visible output. Continue and produce a visible response." &&
  !message.content.some((part) => part.type === "file")

/** Whether OpenCode counts this part as visible output of its step (reasoning doesn't). */
export function isVisiblePart(part: Part): boolean {
  return (part.type === "text-delta" && part.delta.trim().length > 0) ||
    part.type === "tool-input-start" || part.type === "tool-call"
}
type Controller = ReadableStreamDefaultController<Part>
/** A chat's subagents, kept across its turns (see lineageOf). */
type Lineage = Pick<Run, "spawnedChildren" | "childParents" | "chatRoots" | "ownedChildTurns" | "foreignChildTurns" | "endedChildren">
type TurnSettings = { model: string; effort?: string; cwd: string; fast: boolean; mode: ApprovalMode; sandboxReady: boolean; contextWindow?: number }
/** `subagent`: OpenCode gave the chat a parent session (see holdForCommands). */
type SessionDetails = { title?: string; cwd?: string; subagent?: boolean }
type Selection = {
  model: string; effort?: string; fast: boolean; mode?: ApprovalMode; codeMode?: boolean; sandboxReady?: boolean
  /** The model's context window as reported to OpenCode (its limit.context). */
  contextWindow?: number
}
/** `ids`: all the user messages a follow-up merges (Codex gets them all; see sentMessages). */
type PromptInput = ({ input: UserInput[]; id?: string } | { messages: readonly UserMessage[]; id?: string }) & { ids?: string[] }
export type { ApprovalInput } from "./approvals.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

interface BridgeOptions {
  paths: ResolveProfilesOptions
  cwd: string
  selection(profile: ProfileInfo, modelId: string, variant?: string, sessionId?: string, agent?: string): Selection | Promise<Selection>
  profileActive?(profile: ProfileInfo): boolean
  session?(sessionId: string): Promise<SessionDetails>
  history?(sessionId: string): Promise<readonly unknown[]>
  modelContext?(profile: ProfileInfo, model: string, window: number): void
  unauthorized?(profile: ProfileInfo): void
  assertPermission?(input: ApprovalInput): Promise<void>
  cancelPermission?(sessionId: string, approvalId: string): Promise<void>
  onBackgroundError?(error: unknown): void
  /** Running subagents and commands of a chat changed (throttled; an empty list once nothing runs). */
  onActivity?(profileId: string, sessionId: string, items: readonly Activity[]): void
  toolTimeoutMs?: number
  /** How long a continuation reads OpenCode's session for tool results its request lacks (tests). */
  historyReadMs?: number
  /** How long Codex has to confirm it stopped a compaction past its deadline (tests). */
  compactionStopMs?: number
  /** How long a steer waits for native tools to settle before the step ends for it (tests). */
  handOverWaitMs?: number
  /** How long a request from a not-yet-adopted thread waits (tests). */
  heldRequestMs?: number
  interruptTimeoutMs?: number
  /** How often running commands are checked against Codex's list, and how new one may be to be spared (tests). */
  commandCheckMs?: number
  commandGraceMs?: number
  /** How long a turn may be silent before its reply gets a notice (tests). */
  silenceNoticeMs?: number
  /**
   * Starts a turn in an idle chat with the wake text (OpenCode's synthetic message), so Codex can
   * report background commands that ended. False: the chat can't take it now (another model).
   */
  wakeSession?(profileId: string, sessionId: string, text: string): Promise<boolean>
  /** How long command ends are gathered before a wake, and when a failed wake is retried (tests). */
  wakeDelayMs?: number
  wakeRetryMs?: number
  /** Cached account usage only. Never fetch to check a guard. */
  usage?(profileId: string): UsageSummary
}

interface Handle {
  readonly client: AppServerClient
  readonly threadId: string
  readonly ephemeral: boolean
  settings: TurnSettings
  plan: boolean
  idle?: ReturnType<typeof setTimeout>
}

interface Run {
  readonly key: string
  readonly profile: ProfileInfo
  /** A subagent's chat: its parent takes the end of the reply as the subagent's result. */
  subagent?: boolean
  readonly sessionId?: string
  readonly modelId: string
  step?: Step
  readonly pendingTools: Map<RequestId, PendingTool>
  readonly deliveredTools: Set<string>
  /** Results of delivered tool calls taken from a compaction's transcript (see captureToolResults). */
  capturedResults?: Map<string, LanguageModelV3ToolResultOutput>
  readonly buffered: Part[]
  bufferedSize: number
  tools?: Set<string>
  toolNames?: Record<string, string>
  usedAttachments?: boolean
  toolFlush?: ReturnType<typeof setTimeout>
  continuationTimer?: ReturnType<typeof setTimeout>
  followUp?: PromptInput
  cleanEnd?: boolean
  hasRealReply?: boolean
  /**
   * Orders what moves the run between OpenCode requests: a continuation taking over the run (with
   * the input its request delivered) and the turn's end run one at a time, in arrival order.
   */
  queue: Promise<void>
  /** Aborted when the run is stopped or ends: what it waits on before or between steps gives up. */
  readonly stopped: AbortController
  /** The turn's end ran (see finalize): a continuation attached later starts its input itself. */
  finalized?: boolean
  /** The step ended for a steered message: output waits for OpenCode's next request (see handOver). */
  detached?: boolean
  /** The next step OpenCode attaches follows a hand-over (see Step.afterSteer). */
  handedOver?: boolean
  /** The turn ended without Codex running one (it already had the message, a title, a side answer). */
  quietFinish?: boolean
  /** A hand-over waits for the step to show something (see handOver). */
  handOverOnOutput?: boolean
  /** A steered message waits for the step's native tools to settle before the step ends. */
  handOverDue?: boolean
  /** The step showed OpenCode tool calls: it ends once its native tools settle (see endToolStep). */
  toolStepDue?: boolean
  toolStepTimer?: ReturnType<typeof setTimeout>
  /** When a step that showed OpenCode tool calls stops waiting for its native tools (see scheduleToolFlush). */
  toolStepLimit?: number
  /** Gives up a hand-over that waits too long for native tools (see handOver). */
  handOverTimer?: ReturnType<typeof setTimeout>
  /** Steered inbox messages not yet seen in a request; true once a step was ended again for one. */
  readonly steerPending: Map<string, boolean>
  /** IDs of the messages OpenCode delivered for this turn that were handed to Codex (see admit). */
  readonly admitted: Set<string>
  readonly started: ReturnType<typeof deferred<boolean>>
  readonly done: ReturnType<typeof deferred<void>>
  readonly steered: Map<string, Promise<boolean>>
  readonly early: { method: string; params: any; id?: RequestId }[]
  readonly approvalItems: Map<string, ThreadItem>
  readonly approvals: Map<RequestId, PendingApproval>
  readonly children: Map<string, string | undefined>
  /** Subagent threads made during this turn. */
  readonly newChildren: Set<string>
  /** This turn's claim on its chat's live subagent status (a newer turn takes it over). */
  activityOwner?: object
  /** When this run began: held child events older than that belong to an earlier turn. */
  readonly createdAt: number
  /** Codex's root of this turn's chain of work: a subagent turn carrying it is this turn's work. */
  rootTurnId?: string
  /**
   * Subagent turns ("<thread>\0<turn>") Codex attributes to this turn (their rootTurnId is this
   * turn's root), while they run. Only their approval and tool requests are this chat's to answer.
   */
  readonly ownedChildTurns: Set<string>
  /** Turns of its subagents' threads that Codex ties to another chat's turn. */
  readonly foreignChildTurns: Set<string>
  /** Its subagents whose task ended at least once. */
  readonly endedChildren: Set<string>
  /**
   * Threads this chat's own threads spawned, as Codex reports it (a spawn's new thread id, or a
   * subAgentActivity "started"); threads only named by wait, send input and the like are not.
   */
  readonly spawnedChildren: Set<string>
  /** Which thread spawned each of them (a subagent's own subagent reports to it, not to the chat). */
  readonly childParents: Map<string, string>
  /** This chat's root turn ids (each turn is its own root): a subagent turn with one is the chat's. */
  readonly chatRoots: Set<string>
  agent?: string
  title?: string
  userMessageId?: string
  /** The first message delivered with this turn's (see deliveredBatch): the conversation before it is history. */
  batchStart?: { index: number; id?: string }
  /** IDs of the messages this turn sends to Codex. */
  batchIds?: string[]
  readonly steeredIds: Set<string>
  deliveryWrite?: Promise<void>
  /** The note about ended commands this turn carries (put back if the turn never starts). */
  wakeNote?: PendingWake
  lastCoveredUserId?: string
  handoffCheckpoint?: string
  stored?: StoredThread
  handle?: Handle
  lease?: ServerLease
  turnId?: string
  translator?: TurnTranslator
  usage?: ThreadTokenUsage["last"]
  outputTokens?: number
  reasoningTokens?: number
  /**
   * `usage` wasn't reported by a step yet. A request that calls an OpenCode tool reports its usage
   * only once the tool's result is back, so in OpenCode's next step: each step reports the newest
   * usage it hasn't, and the turn's last step its own request's.
   */
  usageFresh?: boolean
  /** Codex is compacting: usage reported meanwhile is the compaction's, not the context size. */
  compacting?: boolean
  /** The checkpoint the turn's latest request starts from, if OpenCode compacted the chat. */
  checkpoint?: { readonly summary: string; readonly id?: string }
  /**
   * The most a step reports as its context size, from a compaction by OpenCode in the middle of the
   * turn (Codex can't follow until it ends) until Codex's own: OpenCode would compact after every step.
   */
  sizeCap?: number
  /** Codex compacted since a step last reported the context size: OpenCode still has the old one. */
  compactedSinceReport?: boolean
  finishing?: boolean
  /** Codex already reported this turn's failure through an `error` notification. */
  errorReported?: boolean
  quotaNotice?: string
  interrupted?: boolean
  /** Stop came while the turn was already ending. */
  stoppedLate?: boolean
  interruptTimer?: ReturnType<typeof setTimeout>
  /** Side questions (/btw) delivered into this turn: its end shows their answers if not shown yet. */
  sides?: SideAnswer[]
  /** When Codex last reported anything for this turn (see watchSilence). */
  lastEventAt?: number
  silenceTimer?: ReturnType<typeof setTimeout>
  /** The current silence already got its notice. */
  silenceNoticed?: boolean
  /** Codex sleeps on purpose until then (a `sleep` item, persistent reasoning's `clock.sleep`): not silence. */
  sleepingUntil?: number
}

interface Step {
  owner: Run
  controller: Controller
  options: LanguageModelV3CallOptions
  tools: Set<string>
  cleanupAbort: () => void
  /** Whether this step showed anything yet: OpenCode nudges an empty one (see quietStop). */
  shown?: boolean
  /** The step OpenCode attached after a hand-over (Send now). */
  afterSteer?: boolean
}

interface PendingTool {
  threadId: string
  callId: string
  toolName: string
  input: unknown
  resolve(output: LanguageModelV3ToolResultOutput | undefined): unknown
  cancel(message: string): unknown
  timer: ReturnType<typeof setTimeout>
  /** When the call times out (see enqueueTool), counted from when Codex asked for it. */
  deadline: number
  emitted?: boolean
  /** Waiting for OpenCode's codex.tool permission; not shown to OpenCode as a tool call yet. */
  awaiting?: { approvalId: string }
}

/**
 * A step's usage. OpenCode takes input + output as the context size. The output is the whole
 * step's, and all but the last request's is in that request's input already: it is taken off the
 * cached input, so the sum stays the real size. `maxContext` bounds that sum (see Run.sizeCap).
 */
function usageFor(last?: ThreadTokenUsage["last"], output = last?.outputTokens, reasoning = last?.reasoningOutputTokens, maxContext = Infinity): LanguageModelV3Usage {
  const total = last && Math.min(last.inputTokens, Math.max(1, Math.min(last.inputTokens + last.outputTokens, maxContext) - (output ?? 0)))
  let over = last ? last.inputTokens - total! : 0
  const less = (tokens: number) => {
    const taken = Math.min(tokens, over)
    over -= taken
    return tokens - taken
  }
  const cacheRead = last && less(last.cachedInputTokens)
  const cacheWrite = last?.cacheWriteInputTokens === undefined ? undefined : less(last.cacheWriteInputTokens)
  return {
    inputTokens: {
      total,
      noCache: last && Math.max(0, total! - cacheRead! - (cacheWrite ?? 0)),
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: output,
      text: output === undefined ? undefined : Math.max(0, output - (reasoning ?? 0)),
      reasoning,
    },
  }
}

/** The checkpoint a request's prompt starts from. */
function appliedCheckpoint(options: LanguageModelV3CallOptions): Run["checkpoint"] {
  for (const message of options.prompt.toReversed()) {
    const summary = message.role === "user" ? checkpointSummary(messageText(message)) : undefined
    const id = message.providerOptions?.codexMultiuser?.messageId
    if (summary) return { summary, ...(typeof id === "string" ? { id } : {}) }
  }
}

/** Its ID tells a checkpoint from another: two in a row can have the same summary (a turn of only tool calls). */
function sameCheckpoint(a: Run["checkpoint"], b: Run["checkpoint"]): boolean {
  return a?.id && b?.id ? a.id === b.id : a?.summary === b?.summary
}

function latestInput(options: LanguageModelV3CallOptions): PromptInput {
  const user = options.prompt.findLast((message) => message.role === "user")
  const metadataId = user?.providerOptions?.codexMultiuser?.messageId
  return { messages: user?.content.length ? [user] : [], id: typeof metadataId === "string" ? metadataId : options.headers?.["x-opencode-user-message-id"] }
}

function inputKind(message: UserMessage): "message" | "side" | "wake" {
  const text = messageText(message)
  return isWakeText(text) ? "wake" : parseSideQuestion(text) !== null ? "side" : "message"
}

function isReplyBoundary(message: LanguageModelV3CallOptions["prompt"][number]): boolean {
  return message.role === "tool" || (message.role === "assistant" && !isLocalAssistant(message))
}

function steerFallback(error: unknown): boolean {
  if (!(error instanceof AppServerError)) return false
  const detail = typeof error.data === "object" && error.data ? JSON.stringify(error.data) : ""
  return /activeTurnNotSteerable|no active turn|turn id mismatch|expected (?:active )?turn/i.test(`${error.message} ${detail}`)
}

function heldThread(error: unknown): boolean {
  if (!(error instanceof AppServerError)) return false
  const detail = typeof error.data === "object" && error.data ? JSON.stringify(error.data) : ""
  return /writer.?lock|already (?:locked|held|loaded|in use)|(?:lock|held) by another/i.test(`${error.message} ${detail}`)
}

/** A form-mode elicitation whose schema asks for no fields. */
function emptyForm(params: Record<string, unknown>): boolean {
  if (params.mode !== "form" && params.mode !== "openai/form" && params.mode !== "openaiForm") return false
  const schema = record(params.requestedSchema)
  if (!schema || schema.type !== "object") return false
  const properties = schema.properties === undefined ? {} : record(schema.properties)
  const required = schema.required
  return !!properties && Object.keys(properties).length === 0 && (required === undefined || (Array.isArray(required) && !required.length))
}

function marker(profileId: string): SharedV3ProviderMetadata {
  return { [profileId]: { codexMultiuser: true } }
}

interface HeldRequest {
  readonly threadId: string
  readonly turnId: unknown
  readonly id: RequestId
  readonly method: string
  readonly params: any
  readonly at: number
  readonly timer: ReturnType<typeof setTimeout>
}

/** Unrouted thread events kept per server for a possible subagent adoption: how long, how many. */
const HELD_EVENT_MS = 30_000
const MAX_HELD_EVENTS = 200
const HELD_METHODS = new Set(["turn/started", "turn/completed", "item/started", "item/completed"])
const MAX_HELD_TEXT = 2_000
/** Entries kept per chat for each kind of subagent lineage (oldest dropped first). */
const MAX_LINEAGE = 500
const RECENT_DELIVERY_IDS = 32

/** A Set that forgets its oldest entries beyond a limit. */
class BoundedSet<T> extends Set<T> {
  constructor(private limit: number) {
    super()
  }
  keepAtLeast(size: number) {
    this.limit = Math.max(this.limit, size)
  }
  override add(value: T): this {
    if (this.has(value)) return this
    super.add(value)
    if (this.size > this.limit) this.delete(this.values().next().value as T)
    return this
  }
}

/** How long a request from a not-yet-adopted thread waits, and how many may wait per server. */
const HELD_REQUEST_MS = 10_000
const MAX_HELD_REQUESTS = 20
/** Exact command/file-change items kept with held events for approvals: how many, how big. */
const MAX_HELD_APPROVAL_ITEMS = 20
const MAX_HELD_APPROVAL_BYTES = 256_000

/** A held thread's name fields only. */
function slimThread(thread: any) {
  const pick = (value: unknown) => (typeof value === "string" ? value.slice(0, 200) : null)
  return { id: thread.id, parentThreadId: thread.parentThreadId, agentNickname: pick(thread.agentNickname), agentRole: pick(thread.agentRole), name: pick(thread.name) }
}

/** The threads an item reports its thread spawned as subagents (Codex's own spawn reports only). */
function spawnedThreads(method: string, item: any): string[] | undefined {
  const ids = item?.type === "subAgentActivity" && item.kind === "started" ? [item.agentThreadId]
    : item?.type === "collabAgentToolCall" && item.tool === "spawnAgent" && method === "item/completed" && item.status === "completed" ? item.receiverThreadIds
    : undefined
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0) : undefined
}

/** What the live status needs from a held child event (no diffs, outputs or tool arguments). */
function slimEvent(params: any) {
  const text = (value: unknown) => (typeof value === "string" ? value.slice(0, MAX_HELD_TEXT) : undefined)
  const item = (raw: any) => {
    if (!raw || typeof raw !== "object") return undefined
    const content = Array.isArray(raw.content)
      ? raw.content.filter((part: any) => part?.type === "text").slice(0, 1).map((part: any) => ({ type: "text", text: text(part.text) }))
      : undefined
    const changes = Array.isArray(raw.changes) ? raw.changes.slice(0, 20).map((change: any) => ({ path: text(change?.path) })) : undefined
    const states = raw.agentsStates && typeof raw.agentsStates === "object"
      ? Object.fromEntries(Object.entries(raw.agentsStates).slice(0, 50).map(([id, state]: [string, any]) => [id, { status: state?.status, message: text(state?.message) }]))
      : undefined
    return {
      type: raw.type, id: raw.id, command: text(raw.command), server: text(raw.server), tool: text(raw.tool),
      // A command's process, so it can be stopped once the thread is adopted.
      processId: typeof raw.processId === "string" ? raw.processId.slice(0, 100) : undefined,
      commandActions: Array.isArray(raw.commandActions)
        ? raw.commandActions.slice(0, 2).map((action: any) => ({ type: action?.type, command: text(action?.command), name: text(action?.name), path: text(action?.path) }))
        : undefined,
      text: raw.type === "agentMessage" ? text(raw.text) : undefined, content, changes,
      // Subagent fields (they also route grandchildren).
      status: raw.status, kind: raw.kind, model: text(raw.model), prompt: text(raw.prompt), agentPath: text(raw.agentPath),
      agentThreadId: raw.agentThreadId, agentsStates: states,
      receiverThreadIds: Array.isArray(raw.receiverThreadIds) ? raw.receiverThreadIds.slice(0, 50) : undefined,
    }
  }
  const turn = params?.turn
  return {
    // Marks a projection: never used as approval context.
    held: true,
    threadId: params.threadId,
    turnId: params.turnId,
    ...(params.item ? { item: item(params.item) } : {}),
    ...(turn ? {
      turn: {
        id: turn.id, rootTurnId: turn.rootTurnId, status: turn.status, durationMs: turn.durationMs,
        error: turn.error ? { message: text(turn.error.message) } : null,
        items: Array.isArray(turn.items) ? turn.items.filter((i: any) => i?.type === "agentMessage").slice(-1).map(item) : [],
      },
    } : {}),
  }
}

function usageRejected(info: unknown, message: unknown): boolean {
  return info === "usageLimitExceeded" ||
    (typeof message === "string" && /^(?:you['\u2019]ve hit your usage limit|usage limit (?:reached|exceeded))\b/i.test(message.trim()))
}

export class CodexBridge {
  private readonly quotaBlocks = new Map<string, { at: number; until: number; reset: number }>()

  clearQuota(profileId: string): void {
    this.quotaBlocks.delete(profileId)
  }

  private rejectQuota(profileId: string, message: unknown): string {
    const at = Date.now()
    const usage = this.options.usage?.(profileId)
    const reset = Math.max(0, ...[usage?.primary, usage?.secondary].map((w) =>
      w && w.usedPercent >= 100 && w.resetsAt && w.resetsAt * 1000 > at ? w.resetsAt : 0))
    const reason = typeof message === "string" && message.trim() ? redactSecrets(message) : "Codex usage limit reached."
    // Keep the upstream message in this chat only. Other chats share just the deadline.
    this.quotaBlocks.set(profileId, { at, until: reset ? reset * 1000 : at + 60_000, reset })
    return reset ? reason + " Quota " + resetText(reset, at) + "." : reason
  }

  private blockedByQuota(profileId: string): string | undefined {
    const block = this.quotaBlocks.get(profileId)
    if (!block) return
    const usage = this.options.usage?.(profileId)
    if (Date.now() >= block.until || (usage && usage.fetchedAt > block.at && !usage.error &&
        !usage.limitReached && usage.primary && usage.primary.usedPercent < 100 &&
        (!usage.secondary || usage.secondary.usedPercent < 100))) {
      this.clearQuota(profileId)
      return
    }
    return block.reset
      ? "Codex usage limit reached. Quota " + resetText(block.reset) + "."
      : "Codex usage limit reached. Try again in a minute or switch profiles."
  }

  private readonly threads: ThreadStore
  private readonly attachments: AttachmentStore
  private readonly active = new Map<string, Run>()
  private readonly continuations = new Map<string, Run>()
  private readonly handles = new Map<string, Handle>()
  private readonly routes = new Map<AppServerClient, Map<string, Run>>()
  /** IDs accepted by a steer, including after OpenCode delivers the request for them. */
  private readonly steeredMessages = new Map<string, BoundedSet<string>>()
  /** User messages folded into a checkpoint the plugin made, by chat and summary hash (memory only). */
  private readonly checkpointTails = new Map<string, any[]>()
  /** The thread a checkpoint the plugin made covers, by chat and summary hash (see noteCheckpointCoverage). */
  private readonly checkpointCoverage = new Map<string, { profileId: string; threadId: string }>()
  private readonly compacting = new Map<string, Promise<void>>()
  /** The context size each chat's steps last reported to OpenCode. */
  private readonly reportedSizes = new Map<string, number>()
  /** Codex threads (profile and thread ID) whose timed-out compaction Codex didn't confirm stopped, by the app-server running it. */
  private readonly heldCompactions = new Map<string, AppServerClient>()
  private readonly unsubscribe: () => void
  private disposed = false
  /** Live subagent status per chat ("<profile>|<session>"), from that chat's newest turn only. */
  private readonly activity = new Map<string, SubagentActivity[]>()
  private readonly activityOwners = new Map<string, object>()
  private readonly activityEmits = new Map<string, { at: number; timer?: ReturnType<typeof setTimeout> }>()
  /**
   * Events of threads not (yet) known to be a turn's subagents, per server: a child's first events
   * can arrive before the parent item that names it. Short-lived and bounded; replayed on adoption.
   */
  private readonly held = new Map<AppServerClient, { threadId: string; method: string; params: any; at: number }[]>()
  private heldSweep?: ReturnType<typeof setTimeout>
  private readonly chatLineage = new Map<string, Lineage>()
  /**
   * Approval and tool requests from a thread not (yet) known to be a turn's subagent: they wait a
   * little for the turn to adopt it (then take the normal checks), and are declined if it doesn't.
   */
  private readonly heldRequests = new Map<AppServerClient, HeldRequest[]>()
  /** Commands running in chats' Codex threads, by "<profile>\0<thread>" (see CommandWatch). */
  private readonly commands = new Map<string, CommandWatch>()
  /** Side questions (/btw) asked with "send now", by chat and inbox message ID (see steerSession). */
  private readonly sideAnswers = new Map<string, Map<string, SideAnswer>>()
  /** Notices about commands the plugin's stops ended, by chat (run key): the next reply shows them. */
  private readonly stoppedNotices = new Map<string, string>()
  /** Notes about commands that ended after their turn, by chat (run key), until a turn carries them. */
  private readonly wakes = new Map<string, PendingWake>()
  /** A subagent's reply held open for the commands its turn left running (see holdForCommands), by run key. */
  private readonly heldSteps = new Map<string, Run>()
  /** Whether each chat is a subagent's, as OpenCode last said (by run key). */
  private readonly subagentChats = new Map<string, boolean>()
  /** IDs of the user messages a chat's turns sent to Codex (bounded; see deliveredBatch). */
  private readonly sentMessages = new Map<string, BoundedSet<string>>()

  constructor(private readonly servers: ServerManager, private readonly options: BridgeOptions) {
    this.threads = new ThreadStore(options.paths)
    this.attachments = new AttachmentStore(options.paths)
    this.unsubscribe = servers.subscribe({
      notification: (profile, client, method, params) => {
        this.watchCommand(profile.id, client, method, params)
        const routes = this.routes.get(client)
        if (method === "thread/started") {
          this.lineage(client, params)
          return
        }
        const run = routes?.get(params?.threadId)
        if (method === "serverRequest/resolved") {
          // Also while a turn follows the subagent again: what it asked before stays with its watch.
          const watch = this.commands.get(`${profile.id}\0${params?.threadId}`)
          if (watch?.client === client) this.withdrawAgentApprovals(watch, false, params?.requestId)
        }
        if (!run && method === "serverRequest/resolved") {
          this.dropRequests(client, (r) => r.threadId === params?.threadId && r.id === params?.requestId, false)
        } else if (!run) this.hold(client, method, params)
        else if (!run.finishing) this.dispatch(run, method, params)
      },
      request: (profile, client, id, method, params) => {
        if (method === "applyPatchApproval" || method === "execCommandApproval") {
          client.respond(id, { decision: { denied: { rejection: "Use a Codex v2 thread for OpenCode approvals." } } })
          return true
        }
        if (!isApproval(method) && method !== "item/tool/call") return false
        const run = this.routes.get(client)?.get(params?.threadId)
        // A subagent an earlier turn left working asks by itself, also while a later turn runs.
        if ((!run || run.finishing || isApproval(method)) && this.lateRequest(profile.id, client, id, method, params)) return true
        if (!run) this.holdRequest(client, id, method, params)
        else this.routeRequest(run, client, id, method, params)
        return true
      },
      exit: (_, client) => {
        for (const [key, handle] of this.handles) {
          if (handle.client !== client) continue
          clearTimeout(handle.idle)
          this.handles.delete(key)
        }
        for (const run of this.routes.get(client)?.values() ?? []) {
          void this.finish(run, undefined, new Error("Codex app-server exited during the turn"))
        }
        this.routes.delete(client)
        this.held.delete(client)
        for (const request of this.heldRequests.get(client) ?? []) clearTimeout(request.timer)
        this.heldRequests.delete(client)
        // Its processes ended with it (the plugin's own stops noted theirs already).
        const watches = [...this.commands.values()].filter((watch) => watch.client === client)
        if (!this.disposed) this.noteStopped(this.runningByChat(watches), "exited")
        for (const watch of watches) this.dropWatch(watch)
      },
    })
  }

  /**
   * Follows the commands of chats' Codex threads: started in a chat's turn, until Codex reports
   * their end (also after the turn: unified exec keeps them running past it and past Stop).
   */
  private watchCommand(profileId: string, client: AppServerClient, method: string, params: any): void {
    if (method !== "item/started" && method !== "item/completed" && method !== "item/commandExecution/outputDelta" &&
        method !== "turn/started" && method !== "turn/completed") return
    const threadId = params?.threadId
    if (typeof threadId !== "string") return
    const key = `${profileId}\0${threadId}`
    let watch = this.commands.get(key)
    if (watch && watch.client !== client) {
      this.dropWatch(watch)
      watch = undefined
    }
    if (method === "turn/started" || method === "turn/completed") {
      if (!watch) return
      this.threadTurn(watch, method === "turn/started")
      this.agentTurn(watch, method === "turn/started", params.turn)
      return
    }
    if (method === "item/commandExecution/outputDelta") {
      const item = watch?.items.get(params.itemId)
      if (item) {
        const quiet = Date.now() - item.lastOutputAt > 60_000
        item.lastOutputAt = Date.now()
        if (typeof params.delta === "string") item.output = tail(item.output + params.delta)
        if (quiet) this.pushActivity(watch!.chatKey)
      }
      return
    }
    const item = params.item
    if (watch?.items.has(AGENT_ITEM)) this.agentItem(watch, method, item, params.turnId)
    if (item?.type !== "commandExecution" || typeof item.id !== "string" || !item.id) return
    if (method === "item/completed") {
      if (watch) this.commandEnded(watch, item.id, item)
      return
    }
    const run = this.routes.get(client)?.get(threadId)
    if (run) this.trackCommand(run, threadId, item)
    // A subagent that outlived its turn: no turn follows its thread any more.
    else if (watch?.items.has(AGENT_ITEM)) this.addCommand(watch, item)
  }

  /**
   * Follows a command a chat's turn started: in the chat's own thread, or in a subagent thread Codex
   * reports this chat spawned (a thread only named by an agent call isn't the chat's).
   */
  private trackCommand(run: Run, threadId: string, item: any): void {
    const client = run.handle?.client
    if (!run.sessionId || !client || typeof item?.id !== "string" || !item.id) return
    const main = run.handle!.threadId === threadId
    if (!main && !run.spawnedChildren.has(threadId)) return
    this.addCommand(this.watchThread(run.profile.id, run.sessionId, client, threadId, main ? undefined : run.translator?.agentLabel(threadId) ?? "subagent"), item)
  }

  /** The watch of one of a chat's threads (made if there is none). */
  private watchThread(profileId: string, sessionId: string, client: AppServerClient, threadId: string, agent?: string): CommandWatch {
    const key = `${profileId}\0${threadId}`
    const known = this.commands.get(key)
    if (known?.client === client) return known
    if (known) this.dropWatch(known)
    const watch: CommandWatch = {
      key, chatKey: `${profileId}|${sessionId}`, profileId, sessionId, client, threadId, items: new Map(),
      // Work starts in a turn of its thread.
      turnRunning: true, wake: true, ...(agent ? { agent } : {}),
    }
    this.commands.set(key, watch)
    return watch
  }

  private addCommand(watch: CommandWatch, item: any): void {
    if (watch.items.has(item.id)) return
    const now = Date.now()
    watch.items.set(item.id, {
      itemId: item.id, label: commandLabel(item.command), startedAt: now, lastOutputAt: now, output: "",
      ...(typeof item.processId === "string" && item.processId ? { processId: item.processId } : {}),
    })
    this.commandsChanged(watch)
  }

  /**
   * A turn ended while subagents it started still work (Codex lets them go on): each is followed as
   * the chat's commands are, so it stays in the live status, keeps its app-server, and gets a note
   * when it ends. Synchronous with the turn's end: their next events may be right behind it.
   */
  private followAgents(run: Run): void {
    const client = run.handle?.client
    if (!run.sessionId || !client || client.closed || this.disposed) return
    for (const agent of run.translator?.unfinishedAgents() ?? []) {
      // Another chat's turn may use the thread by now: its result isn't this chat's.
      if (!run.spawnedChildren.has(agent.id) || (agent.turnId && run.foreignChildTurns.has(`${agent.id}\0${agent.turnId}`))) continue
      const watch = this.watchThread(run.profile.id, run.sessionId, client, agent.id, agent.label)
      this.followAgent(watch, agent, run.agent)
      const followed = watch.items.get(AGENT_ITEM)?.subagent
      if (followed && !run.interrupted) {
        // What it asked the user stays asked, and can still be answered.
        for (const [id, pending] of run.approvals) {
          if (pending.threadId !== agent.id) continue
          run.approvals.delete(id)
          pending.owner = followed.approvals
          followed.approvals.set(id, pending)
        }
        for (const [key, item] of run.approvalItems) if (key.startsWith(`${agent.id}\0`)) followed.approvalItems.set(key, item)
      }
      // A stopped OpenCode subagent is stopped with what it started (see interrupt).
      if (run.interrupted && run.subagent) void this.stopAgent(watch)
    }
    // Started, but not at work yet: the turn's end came between the two.
    for (const id of run.newChildren) {
      if (run.children.get(id) || !run.spawnedChildren.has(id) || run.endedChildren.has(id) || run.translator?.agentFinished(id)) continue
      const label = run.translator?.agentLabel(id) ?? "subagent"
      const watch = this.watchThread(run.profile.id, run.sessionId, client, id, label)
      this.followAgent(watch, { label, startedAt: Date.now(), tools: 0 }, run.agent)
      if (run.interrupted && run.subagent) void this.stopAgent(watch)
    }
  }

  private followAgent(
    watch: CommandWatch, agent: Pick<SubagentActivity, "label" | "startedAt" | "tools"> & Partial<SubagentActivity> & { turnId?: string; result?: string },
    permissionsOf: string | undefined,
  ): void {
    if (watch.items.has(AGENT_ITEM)) return
    watch.items.set(AGENT_ITEM, {
      itemId: AGENT_ITEM, label: agent.label, startedAt: agent.startedAt, lastOutputAt: Date.now(), output: tail(agent.result ?? ""), outlived: true,
      subagent: {
        approvals: new Map(), approvalItems: new Map(), ...(permissionsOf ? { permissionsOf } : {}), tools: agent.tools, ...(agent.turnId ? { turnId: agent.turnId } : {}), ...(agent.description ? { description: agent.description } : {}),
        ...(agent.lastAction ? { lastAction: agent.lastAction } : {}),
      },
    })
    this.commandsChanged(watch)
  }

  /** A followed subagent's own turn started, or ended (and the subagent's task with it). */
  private agentTurn(watch: CommandWatch, started: boolean, turn: any, settled = false): void {
    const item = watch.items.get(AGENT_ITEM)
    if (!item?.subagent) return
    const turnId = typeof turn?.id === "string" ? turn.id : undefined
    const lineage = this.chatLineage.get(this.key(watch.profileId, watch.sessionId))
    const active = this.active.get(this.key(watch.profileId, watch.sessionId))
    if (started) {
      const root = typeof turn?.rootTurnId === "string" && turn.rootTurnId ? turn.rootTurnId : undefined
      // Another chat's turn uses the thread: the task followed here is over, and that one isn't the chat's.
      // (While a turn of the chat's own is starting, its ID isn't known yet: decided at the end.)
      const known = root !== undefined && lineage?.chatRoots.has(root)
      if (lineage && root && !known && !(active && !active.turnId)) return this.agentEnded(watch, "interrupted")
      if (turnId) {
        item.subagent.turnId = turnId
        item.subagent.rootTurnId = root
        if (known) lineage?.ownedChildTurns.add(`${watch.threadId}\0${turnId}`)
      }
      if (item.stopping) void this.stopAgent(watch)
      return
    }
    if (item.subagent.turnId && turnId && item.subagent.turnId !== turnId) return
    const root = item.subagent.rootTurnId
    if (lineage && root && !lineage.chatRoots.has(root)) {
      if (!active || active.turnId || settled) return this.agentEnded(watch, "interrupted")
      return void active.started.promise.then(() => this.agentTurn(watch, false, turn, true))
    }
    if (turnId) lineage?.ownedChildTurns.delete(`${watch.threadId}\0${turnId}`)
    const final = (Array.isArray(turn?.items) ? turn.items : [])
      .filter((entry: any) => entry?.type === "agentMessage" && typeof entry.text === "string" && entry.text.trim()).at(-1)
    if (final) item.output = tail(final.text)
    this.agentEnded(watch, typeof turn?.status === "string" ? turn.status : "completed", typeof turn?.error?.message === "string" ? turn.error.message : undefined)
  }

  /** What a followed subagent does, for the live status; its latest message is its result. */
  private agentItem(watch: CommandWatch, method: string, item: any, turnId: unknown): void {
    const known = watch.items.get(AGENT_ITEM)
    if (!known?.subagent || !item || typeof item !== "object") return
    known.lastOutputAt = Date.now()
    // Its own subagents are the chat's too.
    const spawned = spawnedThreads(method, item)
    if (spawned) {
      const label = agentName(typeof item.agentPath === "string" ? item.agentPath : undefined)
      for (const threadId of spawned) this.followSpawned(watch, threadId, label)
      return
    }
    const key = `${watch.threadId}\0${turnId}\0${item.id}`
    if (method === "item/completed") {
      known.subagent.approvalItems.delete(key)
      if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) known.output = tail(item.text)
      return
    }
    if (item.type === "commandExecution" || item.type === "fileChange") known.subagent.approvalItems.set(key, item)
    const action = childAction(item)
    if (!action) return
    known.subagent.tools += 1
    known.subagent.lastAction = clean(action, MAX_ACTIVITY_ACTION)
    this.pushActivity(watch.chatKey)
  }

  /**
   * A followed subagent started one of its own: followed the same way. Codex names it twice, by its
   * thread's start (before its first turn) and by the item that started it, in either order.
   */
  private followSpawned(parent: CommandWatch, threadId: string, name: string | undefined): void {
    const permissionsOf = parent.items.get(AGENT_ITEM)?.subagent?.permissionsOf
    const label = name && clean(name, 80)
    const known = this.commands.get(`${parent.profileId}\0${threadId}`)
    const item = known?.client === parent.client ? known.items.get(AGENT_ITEM) : undefined
    if (known && item) {
      if (label && item.label === "subagent") item.label = known.agent = label
      return this.pushActivity(parent.chatKey)
    }
    const lineage = this.chatLineage.get(this.key(parent.profileId, parent.sessionId))
    // Followed before, and ended since: this is only the later of its two reports.
    if (lineage?.endedChildren.has(threadId)) return
    // Not after Reset: the chat has another thread by then.
    if (lineage && parent.wake) this.addChild(lineage, threadId, parent.threadId)
    const child = this.watchThread(parent.profileId, parent.sessionId, parent.client, threadId, label || "subagent")
    child.wake = parent.wake
    this.followAgent(child, { label: label || "subagent", startedAt: Date.now(), tools: 0 }, permissionsOf)
  }

  /**
   * A followed subagent ended. Codex passes its result on only to a turn running at that moment (or
   * to the subagent that started it, while that one works); otherwise nobody would ever tell the
   * chat, so it gets a note.
   */
  private agentEnded(watch: CommandWatch, status: string, error?: string): void {
    const item = watch.items.get(AGENT_ITEM)
    if (!item) return
    this.withdrawAgentApprovals(watch, true)
    watch.items.delete(AGENT_ITEM)
    const key = this.key(watch.profileId, watch.sessionId)
    this.chatLineage.get(key)?.endedChildren.add(watch.threadId)
    const run = this.active.get(key)
    const parent = this.chatLineage.get(key)?.childParents.get(watch.threadId)
    const told = (run?.turnId && !run.finishing && !run.interrupted) ||
      (parent && this.commands.get(`${watch.profileId}\0${parent}`)?.items.has(AGENT_ITEM))
    if (!told && !item.stopping && status !== "interrupted") {
      const failed = status === "failed"
      this.queueWake(watch, { label: item.label, output: (failed && error ? redactSecrets(error) : "") || item.output, subagent: failed ? "failed" : "completed" })
    }
    this.commandsChanged(watch)
  }

  /**
   * A request from a subagent no turn follows any more. Its approvals are asked as in a turn; an
   * OpenCode tool can't run without one. False when the thread isn't such a subagent.
   */
  private lateRequest(profileId: string, client: AppServerClient, id: RequestId, method: string, raw: unknown): boolean {
    const params = record(raw) ?? {}
    const watch = this.commands.get(`${profileId}\0${params.threadId}`)
    const agent = watch?.items.get(AGENT_ITEM)?.subagent
    if (!watch || !agent || watch.client !== client) return false
    // Not after Reset, nor for a turn Codex doesn't tie to one of this chat's turns (as in handleRequest).
    const lineage = this.chatLineage.get(this.key(watch.profileId, watch.sessionId))
    if (!watch.wake || !agent.turnId || !lineage) return false
    if (!lineage.ownedChildTurns.has(`${watch.threadId}\0${agent.turnId}`) && !(agent.rootTurnId && lineage.chatRoots.has(agent.rootTurnId))) return false
    if (!isApproval(method)) {
      client.respond(id, toolFailure(TOOL_NEEDS_TURN))
      return true
    }
    const own = params.turnId === agent.turnId || (method === "mcpServer/elicitation/request" && params.turnId == null)
    const item = typeof params.itemId === "string" ? agent.approvalItems.get(`${watch.threadId}\0${params.turnId}\0${params.itemId}`) : undefined
    this.ask({
      client, sessionId: watch.sessionId, agent: agent.permissionsOf, approvals: agent.approvals, id, method, params, threadId: watch.threadId, turnId: agent.turnId,
      approval: own ? approvalFor(method, params, item) : undefined,
      // A question needs a turn to show it in: the subagent goes on without an answer.
      form: () => undefined,
      reject: () => void this.stopAgent(watch),
    })
    return true
  }

  /** Takes back a followed subagent's open approval prompts (one, or all). */
  private withdrawAgentApprovals(watch: CommandWatch, respond: boolean, only?: RequestId): void {
    const approvals = watch.items.get(AGENT_ITEM)?.subagent?.approvals
    for (const [id, pending] of approvals ?? []) {
      if (only !== undefined && id !== only) continue
      approvals!.delete(id)
      if (respond && !watch.client.closed) watch.client.respond(id, approvalReply(pending.method, pending.params, "cancel"))
      void this.options.cancelPermission?.(watch.sessionId, pending.approvalId).catch(() => {})
    }
  }

  /** A watched thread's turn started or ended: commands still running at its end outlived it. */
  private threadTurn(watch: CommandWatch, running: boolean): void {
    watch.turnRunning = running
    if (!running) for (const item of watch.items.values()) item.outlived = true
  }

  /**
   * A watched command ended (Codex reported it, or it left Codex's list). One that outlived its turn
   * gets a note to Codex (see queueWake), unless the user stopped it.
   */
  private commandEnded(watch: CommandWatch, itemId: string, completed?: { exitCode?: unknown; aggregatedOutput?: unknown }): void {
    const item = watch.items.get(itemId)
    if (!item) return
    watch.items.delete(itemId)
    // Also while a later turn runs: Codex tells it nothing about an earlier turn's command (the note
    // goes to it as a steer, see fireWake).
    if (item.outlived && !item.stopping) {
      const output = typeof completed?.aggregatedOutput === "string" && completed.aggregatedOutput ? tail(completed.aggregatedOutput) : item.output
      this.queueWake(watch, {
        label: item.label, output, ...(watch.agent ? { agent: watch.agent } : {}),
        ...(completed ? { exitCode: typeof completed.exitCode === "number" ? completed.exitCode : null } : {}),
      })
    }
    this.commandsChanged(watch)
  }

  /**
   * Codex never starts a turn by itself when a command ends: a note about it waits for the chat.
   * Ends that come close together share one note; the chat is woken once for it (see fireWake).
   */
  private queueWake(watch: CommandWatch, finished: FinishedCommand): void {
    if (this.disposed || !watch.wake) return
    const key = this.key(watch.profileId, watch.sessionId)
    let wake = this.wakes.get(key)
    if (!wake) this.wakes.set(key, wake = { profileId: watch.profileId, sessionId: watch.sessionId, finished: [], more: 0, requested: false, requests: 0 })
    if (wake.finished.length < MAX_WAKE_COMMANDS) wake.finished.push(finished)
    else wake.more++
    if (!wake.requested) this.armWake(wake)
  }

  private armWake(wake: PendingWake, ms = this.options.wakeDelayMs ?? WAKE_DELAY_MS): void {
    if (wake.timer || this.disposed) return
    wake.timer = setTimeout(() => {
      wake.timer = undefined
      void this.fireWake(wake)
    }, ms)
    wake.timer.unref?.()
  }

  /**
   * Gets a pending note to Codex: a running turn takes it as a steered message; an idle chat is
   * woken with the wake text, whose turn carries it (see execute). A turn about to start, a
   * compaction or a chat on another model leave it for the chat's next turn. Each wake is a model
   * turn, so a chat is woken for one note at most twice (a failed try is retried once).
   */
  private async fireWake(wake: PendingWake): Promise<void> {
    const key = this.key(wake.profileId, wake.sessionId)
    if (this.wakes.get(key) !== wake || wake.requested || this.disposed) return
    const run = this.active.get(key)
    if (run) {
      // A turn still starting takes the note itself (see prepare); one ending gets the chat woken after.
      if (!run.turnId || run.finishing || run.interrupted) return
      this.takeWake(key)
      const steered = await this.steerRun(run, [textInput(wakeNote(wake.finished, wake.more))]).catch(() => false)
      if (!steered) this.restoreWake(wake)
      return
    }
    // A subagent's held reply: once nothing it started runs, Codex gets the note in a new turn of
    // that reply (a command still running sends its own note when it ends).
    const held = this.heldSteps.get(key)
    if (held) {
      if (this.chatCommandsRunning(wake.profileId, wake.sessionId) || !held.step) return
      this.heldSteps.delete(key)
      this.takeWake(key)
      this.forward(held, { input: [textInput(wakeNote(wake.finished, wake.more))] }, wake)
      return
    }
    // A subagent's chat isn't woken: its parent already has its result, and each wake would hand it
    // another. The note waits for the chat's next turn.
    if (this.subagentChats.get(key)) return
    if (this.compacting.has(key) || !this.options.wakeSession || wake.requests >= MAX_WAKE_REQUESTS) return
    wake.requested = true
    wake.requests++
    try {
      const woken = await this.options.wakeSession(wake.profileId, wake.sessionId, WAKE_TEXT)
      if (!woken) wake.requested = false
    } catch (error) {
      this.options.onBackgroundError?.(error)
      wake.requested = false
      if (this.wakes.get(key) === wake && wake.requests < MAX_WAKE_REQUESTS) this.armWake(wake, this.options.wakeRetryMs ?? WAKE_RETRY_MS)
    }
  }

  /** Takes a chat's pending note, for a turn to carry. */
  private takeWake(key: string): PendingWake | undefined {
    const wake = this.wakes.get(key)
    if (!wake) return
    clearTimeout(wake.timer)
    wake.timer = undefined
    this.wakes.delete(key)
    return wake
  }

  /** Puts back a note a turn didn't carry after all (with ends noted since), without waking yet. */
  private restoreWake(wake: PendingWake): void {
    if (this.disposed) return
    const key = this.key(wake.profileId, wake.sessionId)
    const newer = this.wakes.get(key)
    wake.requested = false
    if (newer) {
      clearTimeout(newer.timer)
      const all = [...wake.finished, ...newer.finished]
      wake.finished = all.slice(0, MAX_WAKE_COMMANDS)
      wake.more += newer.more + all.length - wake.finished.length
      wake.requests = Math.max(wake.requests, newer.requests)
    }
    this.wakes.set(key, wake)
  }

  /** The chat's turn ended or its compaction did: a note still waiting wakes it now. */
  private resumeWake(key: string): void {
    const wake = this.wakes.get(key)
    if (wake && !wake.requested && !this.active.has(key)) this.armWake(wake)
  }

  /** A watch's commands changed: its lease, its checks and the chat's live status follow. */
  private commandsChanged(watch: CommandWatch): void {
    if (this.commands.get(watch.key) !== watch) return
    if (!watch.items.size) return this.dropWatch(watch)
    watch.lease ??= this.servers.hold(watch.profileId, watch.client)
    this.scheduleCommandCheck(watch)
    this.pushActivity(watch.chatKey)
  }

  private dropWatch(watch: CommandWatch): void {
    if (this.commands.get(watch.key) === watch) this.commands.delete(watch.key)
    clearTimeout(watch.timer)
    watch.timer = undefined
    this.withdrawAgentApprovals(watch, true)
    watch.items.clear()
    watch.lease?.release()
    watch.lease = undefined
    this.pushActivity(watch.chatKey)
    // A subagent's reply held for these commands goes on (a note) or ends (none).
    this.settleHeld(watch.profileId, watch.sessionId)
  }

  private scheduleCommandCheck(watch: CommandWatch, ms = this.options.commandCheckMs ?? COMMAND_CHECK_MS): void {
    if (watch.timer || !watch.items.size || this.disposed) return
    watch.timer = setTimeout(() => {
      watch.timer = undefined
      void this.checkCommands(watch)
    }, ms)
    watch.timer.unref?.()
  }

  /**
   * Reconciles a watch with Codex's own list of the thread's background terminals: a command Codex
   * no longer runs (its end never reported) is dropped, so nothing keeps the app-server for it.
   */
  private async checkCommands(watch: CommandWatch): Promise<void> {
    if (this.commands.get(watch.key) !== watch) return
    try {
      if (watch.items.has(AGENT_ITEM)) {
        await this.checkAgent(watch).catch((error: unknown) => {
          if (watch.client.closed || !refused(error)) return
          const item = watch.items.get(AGENT_ITEM)
          if (item) item.output ||= "Codex no longer knows this subagent, so how it ended isn't known."
          this.agentEnded(watch, "failed")
        })
      }
      if (this.commands.get(watch.key) !== watch) return
      const live = new Map<string, { processId?: string; command?: string }>()
      let cursor: string | undefined
      for (let page = 0; page < 20 && [...watch.items.values()].some((item) => !item.subagent); page++) {
        const result = await watch.client.request<{ data?: any[]; nextCursor?: string | null }>(
          "thread/backgroundTerminals/list", { threadId: watch.threadId, ...(cursor ? { cursor } : {}) }, { timeoutMs: 5_000 },
        )
        for (const terminal of result?.data ?? []) {
          if (typeof terminal?.itemId === "string") live.set(terminal.itemId, { processId: terminal.processId, command: terminal.command })
        }
        cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined
        if (!cursor) break
      }
      if (this.commands.get(watch.key) !== watch) return
      const now = Date.now()
      for (const [id, item] of watch.items) {
        if (item.subagent) continue
        const terminal = live.get(id)
        if (terminal) {
          if (!item.processId && typeof terminal.processId === "string") item.processId = terminal.processId
          if (typeof terminal.command === "string" && terminal.command.trim()) item.label = commandLabel(terminal.command)
        } else if (now - item.startedAt >= (this.options.commandGraceMs ?? COMMAND_GRACE_MS)) this.commandEnded(watch, id)
      }
    } catch (error) {
      if (watch.client.closed) return this.dropWatch(watch)
      // Codex refused (the thread isn't loaded, an older Codex): its commands can't be followed.
      if (refused(error)) for (const [id, item] of watch.items) if (!item.subagent) watch.items.delete(id)
    }
    this.commandsChanged(watch)
  }

  /** A followed subagent whose end was never reported (its thread is idle, or gone) is let go. */
  private async checkAgent(watch: CommandWatch): Promise<void> {
    const item = watch.items.get(AGENT_ITEM)
    if (!item || Date.now() - item.lastOutputAt < (this.options.commandGraceMs ?? COMMAND_GRACE_MS)) return
    const turnId = item.subagent?.turnId
    const result = await watch.client.request<{ thread?: { status?: { type?: string } } }>("thread/read", { threadId: watch.threadId }, { timeoutMs: 5_000 })
    const status = result?.thread?.status?.type
    if (this.commands.get(watch.key) !== watch || watch.items.get(AGENT_ITEM) !== item || item.subagent?.turnId !== turnId) return
    if (status === "idle" || status === "notLoaded" || status === "systemError") this.agentEnded(watch, status === "systemError" ? "failed" : "completed")
  }

  /**
   * An app-server that didn't stop a turn in time and doesn't answer either is stopped when nobody
   * else uses it: its commands' watches let go of it then (they'd keep a hung server forever).
   */
  private async releaseIfHung(client: AppServerClient): Promise<Map<string, StoppedWork[]>> {
    const watches = [...this.commands.values()].filter((watch) => watch.client === client)
    if (!watches.length || client.closed) return new Map()
    const alive = await client.request("thread/backgroundTerminals/list", { threadId: watches[0].threadId }, { timeoutMs: 5_000 })
      .then(() => true, () => false)
    if (alive) return new Map()
    const running = this.runningByChat(watches)
    for (const watch of watches) this.dropWatch(watch)
    return running
  }

  /** The commands of some watches, by chat (run key), as the notice names them. */
  private runningByChat(watches: readonly CommandWatch[]): Map<string, StoppedWork[]> {
    const running = new Map<string, StoppedWork[]>()
    for (const watch of watches) {
      if (!watch.items.size) continue
      const key = this.key(watch.profileId, watch.sessionId)
      const labels = [...watch.items.values()].map((item): StoppedWork => item.subagent ? { subagent: item.label } : watch.agent ? `${item.label} (subagent ${watch.agent})` : item.label)
      running.set(key, [...running.get(key) ?? [], ...labels])
    }
    return running
  }

  /** The chats' next replies say their commands were stopped, and why. */
  private noteStopped(running: Map<string, StoppedWork[]>, cause: StopCause): void {
    for (const [key, labels] of running) {
      const notice = stoppedCommandsNotice(labels, cause)
      const earlier = this.stoppedNotices.get(key)
      this.stoppedNotices.set(key, earlier ? `${earlier}\n\n${notice}` : notice)
    }
  }

  /** Commands running in a profile's chats (all of them end when its app-server stops). */
  runningCommands(profileId: string): string[] {
    return [...this.runningByChat([...this.commands.values()].filter((watch) => watch.profileId === profileId)).values()].flat().map(stoppedLabel)
  }

  /**
   * The plugin is about to stop a profile's app-server, which ends every command it runs: the
   * chats' next replies say so. Returns the commands, for the caller to show.
   */
  stopProfile(profileId: string, cause: StopCause): string[] {
    this.clearQuota(profileId)
    const watches = [...this.commands.values()].filter((watch) => watch.profileId === profileId)
    const running = this.runningByChat(watches)
    // A removed profile's chats get no reply on it any more: the caller's toast names them instead.
    if (cause !== "removed") this.noteStopped(running, cause)
    // Nor is a chat woken for one: it has no model to answer with.
    if (cause === "removed") for (const [key, wake] of [...this.wakes]) if (wake.profileId === profileId) this.takeWake(key)
    for (const watch of watches) this.dropWatch(watch)
    return [...running.values()].flat().map(stoppedLabel)
  }

  /** Commands running in a chat (run key), as an idle side question lists them. */
  private sideCommands(key: string): SideCommand[] {
    return [...this.commands.values()].filter((watch) => this.key(watch.profileId, watch.sessionId) === key).flatMap((watch) =>
      [...watch.items.values()].filter((item) => !item.stopping).map((item) => ({
        label: item.label, startedAt: item.startedAt, lastOutputAt: item.lastOutputAt, output: item.output,
        ...(item.subagent ? { subagent: true } : watch.agent ? { agent: watch.agent } : {}),
      })))
  }

  /** Commands running in a chat, and subagents that outlived their turn (live status). */
  private commandActivity(chatKey: string): Activity[] {
    const now = Date.now()
    return [...this.commands.values()].filter((watch) => watch.chatKey === chatKey).flatMap((watch) =>
      [...watch.items.values()].map((item): Activity => item.subagent ? {
        id: watch.threadId, kind: "subagent", label: item.label, startedAt: item.startedAt, tools: item.subagent.tools,
        ...(item.subagent.description ? { description: item.subagent.description } : {}),
        ...(item.subagent.lastAction ? { lastAction: item.subagent.lastAction } : {}),
      } : ({
        id: `${watch.threadId}:${item.itemId}`, kind: "command" as const, label: item.label, startedAt: item.startedAt, tools: 0,
        ...(watch.agent ? { agent: watch.agent } : {}),
        ...(now - item.lastOutputAt > 60_000 ? { quietSince: item.lastOutputAt } : {}),
      })))
  }

  /** Stops a command running in a chat (Running now's Stop): Codex ends its process. */
  async stopCommand(profileId: string, sessionId: string, id: string): Promise<boolean> {
    const chatKey = `${profileId}|${sessionId}`
    for (const watch of this.commands.values()) {
      if (watch.chatKey !== chatKey || !id.startsWith(`${watch.threadId}:`)) continue
      const item = watch.items.get(id.slice(watch.threadId.length + 1))
      if (!item) continue
      if (!item.processId) await this.checkCommands(watch)
      if (!item.processId) return false
      // Its end is the user's doing: Codex isn't told about it.
      item.stopping = true
      const result = await watch.client.request<{ terminated?: boolean }>(
        "thread/backgroundTerminals/terminate", { threadId: watch.threadId, processId: item.processId }, { timeoutMs: 10_000 },
      ).catch((error: unknown) => {
        item.stopping = false
        throw error
      })
      if (result?.terminated !== true) item.stopping = false
      return result?.terminated === true
    }
    return false
  }

  private key(profileId: string, sessionId: string): string {
    return `${profileId}:${sessionId}`
  }

  /** Commands and subagents a chat's turns left running, in its own thread or its subagents' threads. */
  private chatCommandsRunning(profileId: string, sessionId: string): boolean {
    const chatKey = `${profileId}|${sessionId}`
    return [...this.commands.values()].some((watch) => watch.chatKey === chatKey && watch.items.size > 0)
  }

  /**
   * A subagent's parent takes the end of its reply as its result. A turn that ended while commands
   * it started still run isn't the end: the reply is held open, and once they finish Codex gets the
   * note about them in a new turn of the same reply (see fireWake). True when the run is held.
   */
  private holdForCommands(run: Run): boolean {
    if (!run.subagent || !run.sessionId || !run.cleanEnd || !run.step || run.step.options.abortSignal?.aborted || this.disposed) return false
    return this.chatCommandsRunning(run.profile.id, run.sessionId)
  }

  /** Ends a held reply (its commands are gone with no note, Stop, a new request, the chat deleted). */
  private endHeld(run: Run, raw: string): void {
    if (this.heldSteps.get(run.key) !== run) return
    this.heldSteps.delete(run.key)
    if (!run.step) return
    this.emit(run, { type: "finish", usage: this.stepUsage(run), finishReason: { unified: "stop", raw } })
    this.closeStep(run)
  }

  /** A held reply whose commands are all done with no note to carry (stopped, or gone from Codex's list) ends. */
  private settleHeld(profileId: string, sessionId: string): void {
    const key = this.key(profileId, sessionId)
    const run = this.heldSteps.get(key)
    if (!run || this.chatCommandsRunning(profileId, sessionId)) return
    // A note that came due while something still ran waits for this moment.
    const wake = this.wakes.get(key)
    if (wake) return this.armWake(wake)
    this.endHeld(run, "completed")
  }

  /** Interrupts a followed subagent's turn (its end is the stop's doing: Codex isn't told about it). */
  private async stopAgent(watch: CommandWatch): Promise<void> {
    const item = watch.items.get(AGENT_ITEM)
    if (!item?.subagent) return
    item.stopping = true
    // Not started yet: interrupted as it starts (see agentTurn).
    if (!item.subagent.turnId) return
    await watch.client.request("turn/interrupt", { threadId: watch.threadId, turnId: item.subagent.turnId }, { timeoutMs: 5_000 })
      .catch(this.options.onBackgroundError ?? (() => {}))
  }

  /** Stopping a subagent stops what it left running too: its parent cancelled it. */
  private async terminateChatCommands(profileId: string, sessionId: string): Promise<void> {
    const chatKey = `${profileId}|${sessionId}`
    for (const watch of [...this.commands.values()]) {
      if (watch.chatKey !== chatKey) continue
      await this.stopAgent(watch)
      if ([...watch.items.values()].some((item) => !item.processId && !item.subagent)) await this.checkCommands(watch)
      await Promise.all([...watch.items.values()].map(async (item) => {
        if (!item.processId) return
        // Its end is the stop's doing: Codex isn't told about it.
        item.stopping = true
        await watch.client.request("thread/backgroundTerminals/terminate", { threadId: watch.threadId, processId: item.processId }, { timeoutMs: 5_000 })
          .catch(this.options.onBackgroundError ?? (() => {}))
      }))
    }
    // A note about commands that ended before the stop goes with them.
    const wake = this.takeWake(this.key(profileId, sessionId))
    if (wake) wake.requested = false
  }

  model(profile: ProfileInfo, modelId: string): LanguageModelV3 {
    return {
      specificationVersion: "v3",
      provider: profile.id,
      modelId,
      supportedUrls: { "image/*": [/^https?:\/\//i] },
      doStream: async (options) => this.stream(profile, modelId, options),
      doGenerate: async (options) => {
        const { stream } = this.stream(profile, modelId, options, true)
        const reader = stream.getReader()
        const parts = new Map<string, Extract<LanguageModelV3Content, { type: "text" | "reasoning" }>>()
        let finish: Finish | undefined
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (value.type === "error") throw value.error
            if (value.type === "finish") finish = value
            if (value.type === "text-delta" || value.type === "reasoning-delta") {
              const prior = parts.get(value.id)
              parts.set(value.id, {
                type: value.type === "text-delta" ? "text" : "reasoning",
                text: (prior?.text ?? "") + value.delta, providerMetadata: value.providerMetadata ?? prior?.providerMetadata,
              })
            }
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
        return {
          content: [...parts.values()], warnings: [], usage: finish?.usage ?? usageFor(),
          finishReason: finish?.finishReason ?? { unified: "stop", raw: undefined },
          providerMetadata: marker(profile.id),
        }
      },
    }
  }

  private stream(profile: ProfileInfo, modelId: string, options: LanguageModelV3CallOptions, generate = false) {
    // The context hook's ID markers, back as tags on their messages before anything reads the prompt.
    const prompt = restoreMessageIds(options.prompt)
    if (prompt !== options.prompt) options = { ...options, prompt }
    const kind = options.headers?.["x-opencode-request-kind"]
    const sessionId = !generate && kind !== "generate" ? options.headers?.["x-opencode-session-id"] : undefined
    const key = this.key(profile.id, sessionId || randomUUID())
    const waiting = this.continuations.get(key)
    // While a Codex turn waits for OpenCode tool results, the chat's next request continues it, even
    // when a compaction dropped the results from its prompt (they're then read from the session).
    if (waiting && !waiting.step && waiting.profile.codexHome === profile.codexHome && kind !== "title" && kind !== "compaction") {
      return this.continueToolStep(waiting, options, resultFromPrompt(options.prompt, waiting.deliveredTools))
    }
    // Results of tools Codex called in a turn that has since ended: no continuation waits for them,
    // and starting a new run would re-send the last user message Codex already received.
    if (!generate && kind !== "generate" && kind !== "title" && kind !== "compaction" &&
        endsWithOwnToolResults(options.prompt, profile.id)) {
      return this.localReply(profile, DEAD_TURN_TOOL_RESULT, "dead_turn_continuation")
    }
    // A new request in a subagent's chat whose reply is held: that reply ends; any note about its
    // commands goes to this turn (see prepare).
    const heldRun = sessionId ? this.heldSteps.get(key) : undefined
    if (heldRun && kind !== "title" && kind !== "compaction") this.endHeld(heldRun, "superseded")
    let step: Step
    const stream = new ReadableStream<Part>({
      start: (controller) => {
        const run = this.newRun(key, profile, modelId, sessionId, options)
        step = this.attach(run, controller, options)
        run.interrupted = options.abortSignal?.aborted
        void this.execute(run, options).catch((error) => this.finish(run, undefined, error))
      },
      cancel: () => this.cancelStep(step),
    })
    return { stream }
  }

  private newRun(key: string, profile: ProfileInfo, modelId: string, sessionId: string | undefined, options: LanguageModelV3CallOptions): Run {
    return {
      key, profile, modelId, sessionId, createdAt: Date.now(), started: deferred<boolean>(), done: deferred<void>(),
      early: [], steered: new Map(), steeredIds: new Set(), approvalItems: new Map(), approvals: new Map(), children: new Map(), newChildren: new Set(), ...this.lineageOf(key, sessionId),
      pendingTools: new Map(), deliveredTools: new Set(), buffered: [], bufferedSize: 0, steerPending: new Map(), admitted: new Set(), queue: Promise.resolve(), stopped: new AbortController(),
      agent: options.headers?.["x-opencode-agent"] || undefined,
      checkpoint: appliedCheckpoint(options),
    }
  }

  /** The usage a step ends with. */
  private stepUsage(run: Run, last = run.usage): LanguageModelV3Usage {
    const usage = usageFor(last, run.outputTokens, run.reasoningTokens, run.sizeCap)
    if (usage.inputTokens.total && run.sessionId) {
      this.reportedSizes.set(run.key, usage.inputTokens.total + (usage.outputTokens.total ?? 0))
      run.compactedSinceReport = false
    }
    return usage
  }

  /** OpenCode may have compacted the chat between two steps of the turn (see Run.sizeCap). */
  private followCheckpoint(run: Run, options: LanguageModelV3CallOptions) {
    const checkpoint = appliedCheckpoint(options)
    if (!checkpoint || sameCheckpoint(checkpoint, run.checkpoint)) return
    run.checkpoint = checkpoint
    const size = this.reportedSizes.get(run.key)
    // Set off by a size from before Codex compacted: there is nothing left to shrink.
    if (run.compactedSinceReport) this.noteCompacted(run)
    // Below what set it off, with room for the results and messages OpenCode adds to it.
    else if (size) run.sizeCap = Math.round(size * 0.7)
  }

  /** Codex compacted the thread since OpenCode applied the chat's checkpoint: the next turn doesn't ask for it again. */
  private noteCompacted(run: Run) {
    if (!run.sessionId || !run.stored || !run.checkpoint) return
    run.stored = { ...run.stored, compactedCheckpoint: summaryKey(run.checkpoint.summary), compactedCheckpointId: run.checkpoint.id }
    this.writeStored(run, run.sessionId, run.stored)
  }

  private attach(run: Run, controller: Controller, options: LanguageModelV3CallOptions): Step {
    const tools = availableTools(options)
    const stop = () => this.interrupt(step.owner)
    const step: Step = { owner: run, controller, options, tools, cleanupAbort: () => options.abortSignal?.removeEventListener("abort", stop), afterSteer: run.handedOver }
    run.handedOver = false
    options.abortSignal?.addEventListener("abort", stop, { once: true })
    run.step = step
    run.tools = tools
    controller.enqueue({ type: "stream-start", warnings: [] })
    return step
  }

  private closeStep(run: Run) {
    const step = run.step
    if (!step) return
    this.clearStepWaits(run)
    step.cleanupAbort()
    run.step = undefined
    try {
      step.controller.close()
    } catch {}
  }

  private clearStepWaits(run: Run) {
    clearTimeout(run.toolStepTimer)
    run.toolStepDue = undefined
    run.toolStepLimit = undefined
    clearTimeout(run.handOverTimer)
    run.handOverDue = false
  }

  private cancelStep(step: Step) {
    const run = step.owner
    if (run.step !== step) return
    step.cleanupAbort()
    this.clearStepWaits(run)
    run.step = undefined
    this.interrupt(run)
  }

  private continueToolStep(
    run: Run, options: LanguageModelV3CallOptions, results: Map<string, LanguageModelV3ToolResultOutput>,
  ) {
    let step: Step | undefined
    let cancelled = false
    const stream = new ReadableStream<Part>({
      start: (controller) => {
        // Taken at once, so no other request continues it; attached in turn (see Run.queue).
        if (this.continuations.get(run.key) === run) this.continuations.delete(run.key)
        clearTimeout(run.continuationTimer)
        for (const [callId, output] of run.capturedResults ?? []) if (!results.has(callId)) results.set(callId, output)
        run.capturedResults = undefined
        void this.serial(run, async () => {
          if (cancelled) return
          await this.resumeStep(run, controller, options, results, (attached) => { step = attached })
        }).catch((error) => {
          this.options.onBackgroundError?.(error)
          this.emit(run, { type: "error", error })
          this.interrupt(run)
        })
      },
      cancel: () => {
        cancelled = true
        if (step) this.cancelStep(step)
        else this.interrupt(run)
      },
    })
    return { stream }
  }

  private async resumeStep(
    run: Run, controller: Controller, options: LanguageModelV3CallOptions, results: Map<string, LanguageModelV3ToolResultOutput>,
    attached: (step: Step) => void,
  ) {
    this.clearContinuation(run)
    const delivered = new Set(run.deliveredTools)
    run.deliveredTools.clear()
    this.followCheckpoint(run, options)
    // Known to the stream at once: a cancel from here on detaches this step (see cancelStep).
    attached(this.attach(run, controller, options))
    const last = options.prompt.findLast((message) => message.role === "user")
    // OpenCode's nudge took the place of the messages the step was handed over for: they still need a boundary.
    if (last && isEmptyStepNudge(last)) for (const id of run.steerPending.keys()) run.steerPending.set(id, false)
    // Steered messages up to this request's own are delivered now.
    const seen = latestInput(options).id
    if (seen && run.steerPending.has(seen)) {
      for (const id of run.steerPending.keys()) {
        run.steerPending.delete(id)
        if (id === seen) break
      }
    }
    if (run.finalized) {
      // The turn ended before this request came: what it delivered starts the follow-up turn.
      const late = run.cleanEnd ? this.followingInput(run, options) : []
      for (const { id } of late) if (id) run.admitted.add(id)
      const sides = this.followingInput(run, options, "side")
      // A wake delivered here, alone: the turn that carries its note streams on in this step.
      const wakes = this.followingInput(run, options, "wake")
      for (const { id } of wakes) if (id) run.admitted.add(id)
      const note = wakes.length && !late.length ? this.takeWake(run.key) : undefined
      // The turn's finish goes last, after any side answers, unless a follow-up turn streams on.
      let finish: Part | undefined
      for (const part of run.buffered.splice(0)) {
        if (part.type === "finish") finish = part
        else this.enqueue(run, part)
      }
      run.bufferedSize = 0
      // Side questions it delivered: answered here (the turn they were asked in is over).
      for (const { message, id } of sides) {
        if (id) run.admitted.add(id)
        const entry = this.askSide(run, parseSideQuestion(messageText(message)) ?? "", id)
        if (entry.shown) continue
        const text = await settleWithin(entry.answer, SIDE_WAIT_MS, options.abortSignal)
        if (entry.shown || !run.step) continue
        entry.shown = true
        this.localText(run, sideAnswerText(entry.question, text ?? SIDE_LATE))
      }
      if (!late.length && !note && (finish || sides.length)) this.enqueue(run, finish ?? { type: "finish", finishReason: { unified: "stop", raw: "side_question" }, usage: usageFor() })
      if (late.length && !options.abortSignal?.aborted) this.forward(run, { messages: late.map(({ message }) => message), id: late.at(-1)?.id, ids: late.flatMap(({ id }) => id ? [id] : []) })
      else if (note && !options.abortSignal?.aborted) {
        this.forward(run, { input: [textInput(wakeNote(note.finished, note.more))], id: wakes.at(-1)?.id }, note)
      } else {
        if (note) this.restoreWake(note)
        this.closeStep(run)
      }
      return
    }
    for (const part of run.buffered.splice(0)) this.enqueue(run, part)
    run.bufferedSize = 0
    if (options.abortSignal?.aborted) this.interrupt(run)
    await this.returnToolResults(run, options, delivered, results)
  }

  /** Runs a task after the run's earlier ones (see Run.queue). */
  private serial(run: Run, task: () => Promise<void> | void): Promise<void> {
    const next = run.queue.then(task)
    run.queue = next.catch(() => {})
    return next
  }

  private async returnToolResults(
    run: Run, options: LanguageModelV3CallOptions, delivered: ReadonlySet<string>,
    results: ReadonlyMap<string, LanguageModelV3ToolResultOutput>,
  ) {
    const missing = new Set([...delivered].filter((callId) => !results.has(callId)))
    // Bounded and given up when the run stops or ends: the turn's end waits for this (Run.queue).
    // Results it can't find in time are answered as lost.
    const stored = missing.size && run.sessionId && this.options.history
      ? await within(this.options.history(run.sessionId), this.options.historyReadMs ?? HISTORY_READ_MS, run.stopped.signal) : undefined
    const recovered = stored ? storedToolResults(stored, missing) : undefined
    await this.admit(run, options)
    for (const [id, call] of run.pendingTools) {
      if (!delivered.has(call.callId)) continue
      // Never left waiting: a result that can't be found is answered as a failure.
      const output = results.get(call.callId) ?? recovered?.get(call.callId)
      this.completeTool(run, id, output ? call.resolve(output) : call.cancel(TOOL_RESULT_LOST))
    }
    // A message steered while no step was open and not delivered yet: end this step too, once.
    const undelivered = [...run.steerPending].filter(([, ended]) => !ended)
    for (const [id] of undelivered) run.steerPending.set(id, true)
    if (undelivered.length) this.handOver(run)
    this.scheduleToolFlush(run)
  }

  /**
   * Hands the messages OpenCode delivered with a step to Codex: steered into the running turn, or
   * kept as the follow-up turn when it can't take them. Runs in the run's queue before the turn's
   * end (see finish), so a turn that ends meanwhile still starts the follow-up.
   */
  private async admit(run: Run, options: LanguageModelV3CallOptions) {
    for (const { message, id } of this.followingInput(run, options, "side")) {
      if (id) run.admitted.add(id)
      const entry = this.askSide(run, parseSideQuestion(messageText(message)) ?? "", id)
      ;(run.sides ??= []).push(entry)
      this.showSideInRun(run, entry)
    }
    // A wake delivered into the running turn: the turn takes its note as a steered message.
    const wakes = this.followingInput(run, options, "wake")
    for (const { id } of wakes) if (id) run.admitted.add(id)
    const note = wakes.length ? this.takeWake(run.key) : undefined
    if (note && !await this.steerRun(run, [textInput(wakeNote(note.finished, note.more))]).catch(() => false)) this.restoreWake(note)
    const queued: { input: UserInput[]; id?: string }[] = []
    for (const { message, id } of this.followingInput(run, options)) {
      if (run.interrupted) return
      if (id) run.admitted.add(id)
      const input = await this.attachments.inputs(run.profile.id, this.attachmentKey(run), [message])
      if (input.length && !await this.steerRun(run, input, id)) queued.push({ input, id })
    }
    if (queued.length) run.followUp = this.mergeFollowUps(queued)
  }

  /**
   * Codex took a steered message into the running turn: the OpenCode step ends now (as a plain stop:
   * OpenCode then delivers its pending inbox), so the message shows in place instead of after the
   * reply. OpenCode's next request
   * continues this same turn, like a tool continuation; the output waits for it meanwhile. A step
   * about to end for tool calls, or one whose request already has the message, is left alone.
   */
  private handOver(run: Run, steered?: string) {
    if (run.finishing || run.interrupted) return
    if (steered) {
      if (run.step && latestInput(run.step.options).id === steered) return
      run.steerPending.set(steered, false)
      if (run.steerPending.size > 64) run.steerPending.delete(run.steerPending.keys().next().value!)
    }
    // Taken back meanwhile: OpenCode would have nothing to deliver, and end its run.
    if (!run.steerPending.size) return
    if (!run.step || run.pendingTools.size) return
    // A step that showed nothing yet isn't ended: it would leave an empty reply (see quietStop).
    if (!run.step.shown) {
      run.handOverOnOutput = true
      return
    }
    // A native tool shown in this step must get its result in it too (OpenCode rejects a result
    // without its call): the step ends once the step's tools have settled.
    const due = !!run.translator?.hasOpenTools()
    if (due) {
      // Bounded: a long command keeps the message for the next boundary (the turn's end or a tool
      // step) rather than holding it here; the step itself streams on and stays interruptible.
      if (!run.handOverDue) {
        run.handOverTimer = setTimeout(() => { run.handOverDue = false }, this.options.handOverWaitMs ?? HANDOVER_WAIT_MS)
        run.handOverTimer.unref?.()
      }
      run.handOverDue = true
      return
    }
    run.handOverDue = false
    run.handOverOnOutput = false
    clearTimeout(run.handOverTimer)
    // Everything steered so far reaches OpenCode at this boundary.
    for (const id of run.steerPending.keys()) run.steerPending.set(id, true)
    for (const part of run.translator?.finish() ?? []) this.emit(run, part)
    this.emit(run, {
      type: "finish", finishReason: { unified: "stop", raw: "steer" },
      usage: this.stepUsage(run, run.usageFresh ? run.usage : undefined),
    })
    run.usage = undefined
    run.outputTokens = undefined
    run.reasoningTokens = undefined
    run.usageFresh = false
    run.detached = true
    run.handedOver = true
    this.continuations.set(run.key, run)
    // OpenCode ends its run after a step without tool calls unless it has a message to deliver:
    // a turn no request comes back for is stopped (OpenCode's own end of the run stops it sooner).
    clearTimeout(run.continuationTimer)
    run.continuationTimer = setTimeout(() => {
      if (this.continuations.get(run.key) !== run || run.step) return
      this.clearContinuation(run)
      this.interrupt(run)
    }, this.options.toolTimeoutMs ?? TOOL_TIMEOUT_MS)
    run.continuationTimer.unref?.()
    this.closeStep(run)
  }

  /**
   * The user messages OpenCode delivered for this turn that Codex doesn't have yet. Told apart by
   * their IDs (tagged in the context hook), not by their place: OpenCode can add its own assistant
   * message after them (the reminder on a run's last step).
   */
  private followingInput(run: Run, options: LanguageModelV3CallOptions, kind: "message" | "side" | "wake" = "message") {
    const { prompt } = options
    const last = prompt.findLastIndex((message) => message.role === "user")
    const users = prompt.flatMap((message, index) => {
      if (message.role !== "user") return []
      const tagged = message.providerOptions?.codexMultiuser?.messageId
      const id = typeof tagged === "string" ? tagged : index === last ? options.headers?.["x-opencode-user-message-id"] : undefined
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim()
      return [{ message, index, id, summary: !!checkpointSummary(text) }]
    })
    // The turn's own message and anything before it are old. Without it in the prompt, a checkpoint
    // replaced it (what is kept after one is newer); otherwise only what follows the model's output.
    const own = run.userMessageId ? users.findLastIndex(({ id }) => id === run.userMessageId) : -1
    const output = own < 0 && users.some(({ summary }) => summary) ? -1
      : prompt.findLastIndex((message, index) => isReplyBoundary(message) &&
        (kind === "message" || index < last || message.role === "tool"))
    const steered = this.steeredMessages.get(run.key)
    const sent = this.sentMessages.get(run.key)
    // OpenCode's final-step reminder follows the newly delivered user messages.
    const lastAssistant = kind === "message" ? -1
      : prompt.findLastIndex((message, index) => index < last && message.role === "assistant")
    return users.flatMap(({ message, index, id, summary }, position) => {
      if (position <= own || summary || !message.content.length) return []
      if ((own < 0 || !id) && index < output) return []
      if (id && (run.admitted.has(id) || steered?.has(id) || sent?.has(id) ||
          run.stored?.steeredMessageIds?.includes(id) || run.stored?.sentMessageIds?.includes(id))) return []
      if (index < lastAssistant || inputKind(message) !== kind || isEmptyStepNudge(message)) return []
      return [{ message, id }]
    })
  }

  /**
   * The user messages OpenCode delivered for a new turn: those after the model's last output (several
   * when queued messages are delivered together). The latest can retry a failed turn. A steered
   * message never starts its own turn, even when it is the last message in the request.
   */
  private deliveredBatch(run: Run, options: LanguageModelV3CallOptions, stored = run.stored) {
    const { prompt } = options
    const output = prompt.findLastIndex((message) => isReplyBoundary(message) ||
      (message.role === "user" && !!checkpointSummary(messageText(message))))
    const last = prompt.findLastIndex((message) => message.role === "user")
    const lastAssistant = prompt.findLastIndex((message) => message.role === "assistant")
    const steered = this.steeredMessages.get(run.key)
    const sent = this.sentMessages.get(run.key)
    const storedSteers = new Set(stored?.steeredMessageIds)
    const storedStarts = new Set(stored?.sentMessageIds)
    return prompt.flatMap((message, index) => {
      if (index <= output || message.role !== "user" || !message.content.length) return []
      const tagged = message.providerOptions?.codexMultiuser?.messageId
      const id = typeof tagged === "string" ? tagged : index === last ? options.headers?.["x-opencode-user-message-id"] : undefined
      const kind = inputKind(message)
      // Any assistant message ends side questions and wake requests. A pending command note can
      // still go with the next ordinary turn.
      if (index < lastAssistant && kind !== "message") return []
      if (id && (steered?.has(id) || storedSteers.has(id) || stored?.lastUserMessageId === id)) return []
      if (id && (index !== last || index < lastAssistant) && (sent?.has(id) || storedStarts.has(id))) return []
      return [{ message, id, index, kind }]
    })
  }

  private batchPrompt(run: Run, messages: readonly { message: UserMessage; id?: string }[]): PromptInput {
    run.userMessageId = messages.at(-1)?.id
    run.batchIds = messages.flatMap(({ id }) => id ? [id] : [])
    return { messages: messages.map(({ message }) => message), id: run.userMessageId }
  }

  private recordDelivery(run: Run, ids: readonly string[], kind: "sentMessageIds" | "steeredMessageIds") {
    const { sessionId } = run
    if (!sessionId || !ids.length) return
    const cache = kind === "sentMessageIds" ? this.sentMessages : this.steeredMessages
    const previous = run.stored?.[kind]
    const limit = Math.max(RECENT_DELIVERY_IDS, ids.length)
    let accepted = cache.get(run.key)
    if (!accepted) cache.set(run.key, accepted = new BoundedSet<string>(limit))
    accepted.keepAtLeast(limit)
    for (const id of ids) accepted.add(id)
    if (!run.stored) return

    const newest = new Set(previous)
    for (const id of ids) {
      newest.delete(id)
      newest.add(id)
    }
    // Record lastTurnId as soon as turn/start succeeds so our own running turn counts as latest.
    const stored = run.stored = { ...run.stored, lastTurnId: run.turnId, [kind]: [...newest].slice(-limit) }
    this.writeStored(run, sessionId, stored)
  }

  /** Multiple steers can succeed together. Writes their snapshots in order before finalizing. */
  private writeStored(run: Run, sessionId: string, stored: StoredThread) {
    const write = () => this.threads.set(run.profile.id, sessionId, stored)
      .catch((error: unknown) => this.options.onBackgroundError?.(error))
    run.deliveryWrite = run.deliveryWrite ? run.deliveryWrite.then(write) : write()
  }

  private mergeFollowUps(messages: { input: UserInput[]; id?: string }[]) {
    return { input: messages.flatMap(({ input }) => input), id: messages.at(-1)?.id, ids: messages.flatMap(({ id }) => id ? [id] : []) }
  }

  private forward(run: Run, followUp: PromptInput, note?: PendingWake) {
    const step = run.step
    if (!step) return
    const next = this.newRun(run.key, run.profile, run.modelId, run.sessionId, step.options)
    run.step = undefined
    step.owner = next
    next.step = step
    next.tools = step.tools
    next.usage = run.usage
    next.outputTokens = run.outputTokens
    next.reasoningTokens = run.reasoningTokens
    next.interrupted = step.options.abortSignal?.aborted
    next.wakeNote = note
    if (followUp.ids?.length) next.batchIds = followUp.ids
    void this.execute(next, step.options, followUp).catch((error) => this.finish(next, undefined, error))
  }

  private rejectRequest(client: AppServerClient, id: RequestId, method: string, params: unknown) {
    if (isApproval(method)) client.respond(id, approvalReply(method, record(params) ?? {}, "cancel"))
    else client.respond(id, toolFailure(TOOL_UNAVAILABLE))
  }

  private handleRequest(run: Run, id: RequestId, method: string, raw: unknown) {
    // A subagent's request is this chat's only if Codex ties its turn to this chat's turn; being
    // named in an agent call (which a model can fill with any thread id) proves nothing.
    const requester = (raw as { threadId?: unknown } | undefined)?.threadId
    if (requester !== run.handle?.threadId) {
      const turn = (raw as { turnId?: unknown } | undefined)?.turnId
      if (typeof requester !== "string" || typeof turn !== "string" || !run.spawnedChildren.has(requester) ||
          !run.ownedChildTurns.has(`${requester}\0${turn}`)) {
        const client = run.handle?.client
        if (client) this.rejectRequest(client, id, method, raw)
        return
      }
    }
    if (isApproval(method)) {
      this.approve(run, id, method, raw)
      return
    }
    const params = record(raw)
    const client = run.handle?.client
    if (!client || !params || run.pendingTools.has(id)) return
    const name = typeof params.tool === "string" && run.toolNames && Object.hasOwn(run.toolNames, params.tool)
      ? run.toolNames[params.tool] : undefined
    const threadId = typeof params.threadId === "string" ? params.threadId : ""
    const expected = threadId === run.handle?.threadId ? run.turnId : run.children.get(threadId)
    if (params.namespace !== TOOL_NAMESPACE || !expected || params.turnId !== expected || !name ||
        typeof params.callId !== "string" || !params.callId || !run.tools?.has(name) || !run.sessionId ||
        run.deliveredTools.has(params.callId) || [...run.pendingTools.values()].some((call) => call.callId === params.callId)) {
      client.respond(id, toolFailure(TOOL_UNAVAILABLE))
      return
    }
    const call = {
      threadId, callId: params.callId, toolName: name, input: params.arguments ?? {},
      resolve: toolResponse, cancel: toolFailure,
    }
    if (relayNeedsGrant(run.handle?.settings.mode, name)) this.gateTool(run, id, call)
    else this.enqueueTool(run, id, call)
  }

  /** Ask and Plan: a relayed tool that can change state runs only after a codex.tool grant. */
  private gateTool(run: Run, id: RequestId, call: Omit<PendingTool, "timer" | "deadline" | "awaiting">) {
    const client = run.handle?.client
    const { assertPermission } = this.options
    if (!client || !run.sessionId || !assertPermission) {
      client?.respond(id, toolFailure("OpenCode tools that change state need approval in this mode, and none is available."))
      return
    }
    const approvalId = randomUUID()
    const awaiting = { approvalId }
    this.enqueueTool(run, id, { ...call, awaiting })
    const current = () => run.pendingTools.get(id)?.awaiting === awaiting
    const source = randomUUID()
    void assertPermission({
      sessionID: run.sessionId, agent: run.agent, action: "codex.tool", resources: [call.toolName], save: [call.toolName],
      metadata: { tool: call.toolName, input: call.input, codexApprovalId: approvalId },
      source: { type: "tool", messageID: `codex-approval-${source}`, id: source },
    }).then(() => {
      if (!current()) return
      const pending = run.pendingTools.get(id)!
      pending.awaiting = undefined
      this.scheduleToolFlush(run)
    }, (error: unknown) => {
      if (!current()) return
      const outcome = record(error)
      const declined = outcome?._tag === "Tool.Error"
      const reason = declined && typeof outcome?.message === "string" && outcome.message.trim() ? `: ${outcome.message}` : "."
      run.pendingTools.get(id)!.awaiting = undefined
      this.completeTool(run, id, toolFailure(`OpenCode declined the ${call.toolName} tool${reason}`))
      if (!declined) this.interrupt(run)
    })
  }

  private enqueueTool(run: Run, id: RequestId, call: Omit<PendingTool, "timer" | "deadline">) {
    const timeout = this.options.toolTimeoutMs ?? TOOL_TIMEOUT_MS
    const timer = setTimeout(() => this.completeTool(run, id, call.cancel("The OpenCode tool timed out.")), timeout)
    timer.unref?.()
    run.pendingTools.set(id, { ...call, timer, deadline: Date.now() + timeout })
    this.scheduleToolFlush(run)
  }

  private completeTool(run: Run, id: RequestId, reply: unknown, respond = true) {
    const call = run.pendingTools.get(id)
    if (!call) return
    clearTimeout(call.timer)
    run.pendingTools.delete(id)
    if (respond) run.handle?.client.respond(id, reply)
    if (call.awaiting && run.sessionId) void this.options.cancelPermission?.(run.sessionId, call.awaiting.approvalId).catch(() => {})
  }

  private scheduleToolFlush(run: Run) {
    if (run.toolFlush || !run.step || run.finishing || run.interrupted || !run.pendingTools.size) return
    run.toolFlush = setTimeout(() => {
      run.toolFlush = undefined
      if (!run.step || run.finishing || run.interrupted) return
      const toEmit: PendingTool[] = []
      for (const [id, call] of run.pendingTools) {
        if (call.emitted || call.awaiting) continue
        if (run.step.tools.has(call.toolName)) toEmit.push(call)
        else this.completeTool(run, id, call.cancel(TOOL_UNAVAILABLE))
      }
      if (!toEmit.length) return
      // Shown at once: OpenCode runs a tool as soon as its call arrives, while the step streams on.
      for (const part of run.translator?.finish() ?? []) this.emit(run, part)
      // The step waits for its native tools no later than half the tool timeout before the first of
      // these calls times out: the other half is OpenCode's to run it and send the next request.
      const margin = (this.options.toolTimeoutMs ?? TOOL_TIMEOUT_MS) / 2
      for (const call of toEmit) {
        call.emitted = true
        run.deliveredTools.add(call.callId)
        run.toolStepLimit = Math.min(run.toolStepLimit ?? Infinity, call.deadline - margin)
        const input = JSON.stringify(call.input)
        this.emit(run, { type: "tool-input-start", id: call.callId, toolName: call.toolName })
        this.emit(run, { type: "tool-input-delta", id: call.callId, delta: input })
        this.emit(run, { type: "tool-input-end", id: call.callId })
        this.emit(run, { type: "tool-call", toolCallId: call.callId, toolName: call.toolName, input })
      }
      run.toolStepDue = true
      this.endToolStep(run)
    }, 20)
    run.toolFlush.unref?.()
  }

  /**
   * Ends a step whose OpenCode tool calls were shown, once the native tools shown in it have their
   * results (OpenCode rejects a result without its call in the same step) and its model request's
   * usage is in, or the wait for that usage is over. Rechecked as Codex reports progress. The
   * OpenCode tools already run meanwhile, so a native tool that needs their work can finish.
   */
  private endToolStep(run: Run) {
    clearTimeout(run.toolStepTimer)
    if (!run.toolStepDue || !run.step || run.finishing || run.interrupted) return
    if (run.translator?.hasOpenTools()) {
      // Bounded: a native tool whose end Codex never reports gets a failed result in this step (a
      // later one is dropped), so the step still ends and its OpenCode results reach Codex before
      // their calls time out (see scheduleToolFlush). With no time left (a long approval), at once.
      const left = (run.toolStepLimit ?? Date.now()) - Date.now()
      if (left > 0) {
        run.toolStepTimer = setTimeout(() => this.endToolStep(run), left)
        run.toolStepTimer.unref?.()
        return
      }
      for (const part of run.translator.failOpenTools(NATIVE_TOOL_LOST)) this.emit(run, part)
    }
    // No wait for this step's own request's usage: Codex sends it only after the tool result,
    // which comes with OpenCode's next request.
    run.toolStepDue = undefined
    for (const part of run.translator?.finish() ?? []) this.emit(run, part)
    this.emit(run, {
      type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: this.stepUsage(run, run.usageFresh ? run.usage : undefined),
    })
    run.usage = undefined
    run.outputTokens = undefined
    run.reasoningTokens = undefined
    run.usageFresh = false
    this.continuations.set(run.key, run)
    this.closeStep(run)
  }

  private clearContinuation(run: Run) {
    if (this.continuations.get(run.key) === run) this.continuations.delete(run.key)
    clearTimeout(run.continuationTimer)
    run.detached = false
    run.handOverDue = false
  }

  private attachmentKey(run: Run): string {
    return run.sessionId ?? run.key
  }

  private inputs(run: Run, prompt: PromptInput): UserInput[] | Promise<UserInput[]> {
    if ("input" in prompt) return prompt.input
    if (prompt.messages.some((message) => message.content.some((part) => part.type === "file"))) {
      run.usedAttachments = true
      return this.attachments.inputs(run.profile.id, this.attachmentKey(run), prompt.messages)
    }
    return prompt.messages.flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [textInput(part.text)] : []))
  }

  private async execute(run: Run, options: LanguageModelV3CallOptions, override?: PromptInput): Promise<void> {
    if (this.disposed) throw new Error("Codex bridge has stopped")
    const kind = options.headers?.["x-opencode-request-kind"]
    let prompt = override ?? latestInput(options)
    let { id } = prompt
    run.userMessageId = id
    if (kind === "title" || kind === "compaction") {
      const text = "messages" in prompt
        ? prompt.messages.flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n")
        : prompt.input.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
      this.localText(run, kind === "title" ? chatTitle(text) : compactionDigest(options.prompt, { dropLastUser: true }))
      return this.finish(run)
    }
    if (run.interrupted || !("messages" in prompt ? prompt.messages.length : prompt.input.length)) return this.finish(run)
    // Commands the plugin's stops ended since the chat's last reply: this one opens with a notice.
    const stopped = run.sessionId ? this.stoppedNotices.get(run.key) : undefined
    if (stopped) {
      this.stoppedNotices.delete(run.key)
      this.localText(run, stopped)
    }
    const batch = override ? [] : this.deliveredBatch(run, options, this.active.get(run.key)?.stored)
    if (!override && !batch.length) return this.finish(run)
    // Side questions (/btw): answered beside the conversation, never sent to Codex as messages.
    const asked = batch.filter(({ kind }) => kind === "side")
    // The wake text isn't the user's either: alone, it starts the turn that carries the note about
    // ended commands; with other messages, their turn carries it (see prepare).
    const wakes = batch.filter(({ kind }) => kind === "wake")
    const rest = batch.filter(({ kind }) => kind === "message")
    const note = wakes.length && !rest.length ? this.takeWake(run.key) : undefined
    if (note) {
      run.wakeNote = note
      for (const { message, id: askedId } of asked) {
        const entry = this.askSide(run, parseSideQuestion(messageText(message)) ?? "", askedId)
        ;(run.sides ??= []).push(entry)
        this.showSideInRun(run, entry)
      }
      prompt = { input: [textInput(wakeNote(note.finished, note.more))], id: wakes.at(-1)!.id }
      id = prompt.id
      run.userMessageId = id
      run.batchStart = { index: batch[0].index, id: batch[0].id }
      run.batchIds = wakes.flatMap(({ id: sentId }) => sentId ? [sentId] : [])
    } else if (!rest.length && (asked.length || wakes.length)) {
      // A wake whose note an earlier turn already carried ends here, without a model call.
      for (const { message, id: askedId } of asked) {
        const entry = this.askSide(run, parseSideQuestion(messageText(message)) ?? "", askedId)
        if (entry.shown) continue
        entry.shown = true
        const text = await settleWithin(entry.answer, SIDE_QUESTION_MS, run.stopped.signal)
        if (text !== undefined) this.localText(run, asked.length > 1 ? sideAnswerText(entry.question, text) : text)
      }
      return this.finish(run)
    } else if (rest.length) {
      for (const { message, id: askedId } of asked) {
        const entry = this.askSide(run, parseSideQuestion(messageText(message)) ?? "", askedId)
        ;(run.sides ??= []).push(entry)
        this.showSideInRun(run, entry)
      }
      // Messages delivered together go to Codex as one turn; what came before them is history.
      prompt = this.batchPrompt(run, rest)
      id = prompt.id
      run.batchStart = { index: batch[0].index, id: batch[0].id }
    }
    if (id && this.steeredMessages.get(run.key)?.has(id)) return this.finish(run)
    while (true) {
      const compaction = this.compacting.get(run.key)
      if (compaction) {
        await compaction.catch(() => {})
        if (run.interrupted) return this.finish(run)
        continue
      }
      const active = this.active.get(run.key)
      if (!active) break
      if (id && active.userMessageId === id) {
        const accepted = await active.started.promise
        await active.done.promise
        if (accepted || run.interrupted) return this.finish(run)
        continue
      }
      if (!override && "messages" in prompt && await active.started.promise && !active.finishing) {
        const pending = this.deliveredBatch(run, options, active.stored).filter(({ kind }) => kind === "message")
        if (!pending.length) return this.finish(run)
        prompt = this.batchPrompt(run, pending)
        id = prompt.id
      }
      if (!active.finishing && await this.steerRun(active, await this.inputs(run, prompt), id, run)) {
        await active.done.promise
        return this.finish(run)
      }
      await active.done.promise
      if (run.interrupted) return this.finish(run)
    }
    this.active.set(run.key, run)
    const prepared = async () => {
      try {
        await this.prepare(run, run.modelId, options, prompt, !override)
      } catch (error) {
        if (heldThread(error)) {
          this.localText(run, "This chat is open in another Codex process. Close it there, or reset the chat to start a new thread.")
          await this.finish(run)
        } else await this.finish(run, undefined, error)
      }
      await run.done.promise
    }
    try {
      if (run.sessionId) await this.threads.claim(run.profile.id, run.sessionId, prepared)
      else await prepared()
    } catch (error) {
      if (error instanceof Error && /^Timed out waiting for lock: .*session-[a-f0-9]{64}\.lock$/i.test(error.message)) {
        this.localText(run, "This chat is open in another Codex process. Close it there, or reset the chat to start a new thread.")
        return this.finish(run)
      }
      throw error
    }
  }

  private async prepare(run: Run, modelId: string, options: LanguageModelV3CallOptions, prompt: PromptInput, includeHandoff: boolean) {
    const session = run.sessionId ? await this.options.session?.(run.sessionId).catch(() => undefined) : undefined
    run.title = session?.title
    if (session) {
      run.subagent = session.subagent === true
      if (run.sessionId) this.subagentChats.set(run.key, run.subagent)
    }
    run.quotaNotice = this.blockedByQuota(run.profile.id)
    if (run.quotaNotice) return this.finish(run)
    const settings = await this.options.selection(run.profile, modelId, options.headers?.["x-opencode-variant"], run.sessionId, run.agent)
    const desired: TurnSettings = {
      ...settings, mode: settings.mode ?? "ask", sandboxReady: settings.sandboxReady !== false, cwd: session?.cwd ?? this.options.cwd,
    }
    if (run.interrupted || this.disposed) return this.finish(run)
    if (this.options.profileActive && !this.options.profileActive(run.profile)) throw new Error("The Codex profile is no longer active")
    run.lease = await this.servers.acquire(run.profile)
    if (run.interrupted || this.disposed) return this.finish(run)
    const { client } = run.lease
    if (run.sessionId) run.stored = await this.threads.get(run.profile.id, run.sessionId)
    if (run.sessionId && run.stored?.stoppedNotice) {
      // Left by the plugin's last stop (see dispose): shown once.
      const { stoppedNotice, ...stored } = run.stored
      this.localText(run, stoppedNotice)
      run.stored = stored
      await this.threads.set(run.profile.id, run.sessionId, stored)
    }
    if (this.compactionHeld(run.profile.id, run.stored?.threadId)) throw new Error(COMPACTION_HELD)
    if (includeHandoff && "messages" in prompt) {
      // Read the receipts under the session claim so they also cover another process's last turn.
      const pending = this.deliveredBatch(run, options).filter(({ kind }) => kind === "message")
      if (!pending.length) return this.finish(run)
      // Keep batchStart at the original batch boundary so filtered receipts stay out of handoff history.
      prompt = this.batchPrompt(run, pending)
    } else if (run.userMessageId && run.stored?.lastUserMessageId === run.userMessageId) return this.finish(run)
    const input = [...await this.inputs(run, prompt)]
    if (!input.length || run.interrupted || this.disposed) return this.finish(run)
    // Commands that ended while the chat was idle: this turn tells Codex, before the user's words.
    const carried = run.sessionId && !run.wakeNote ? this.takeWake(run.key) : undefined
    if (carried) {
      run.wakeNote = carried
      input.unshift(textInput(wakeNote(carried.finished, carried.more)))
    }
    if (run.sessionId && includeHandoff) {
      const prior = this.withCoverage(run.sessionId, promptHistory(run.batchStart ? options.prompt.slice(0, run.batchStart.index + 1) : options.prompt))
      const raw = run.userMessageId && needsSessionHistory(prior, run.stored)
        ? await this.options.history?.(run.sessionId).catch(() => undefined) : undefined
      const stored = raw && sessionHistory(raw, run.batchStart?.id ?? run.userMessageId)
      const whole = raw && sessionHistory(raw)
      const from = run.batchStart?.index ?? options.prompt.findLastIndex((message) => message.role === "user")
      const current = options.prompt.slice(from).filter((message) => message.role === "user").map(messageText)
      const handoff = stored && whole
        ? storedHandoff(stored, whole, prior, run.profile.id, run.stored, current)
        : buildHandoff(prior, run.profile.id, run.stored, current)
      if (handoff) {
        input.unshift(textInput(handoff.text))
        run.handoffCheckpoint = handoff.checkpoint
      }
      // OpenCode stores the compaction after the message that triggered it, so the checkpoint the
      // prompt starts from is looked for in the whole stored history, not only before that message.
      // (Codex's compaction leaves its background terminals running: probed on app-server.)
      const checkpoint = whole && checkpointToCompact(prior, whole, run.profile.id, run.stored)
      if (checkpoint) await this.compactForCheckpoint(run, checkpoint)
    }
    if (run.interrupted || this.disposed) return this.finish(run)
    const handle = await this.resolveThread(run, client, desired, settings.codeMode === true, options)
    run.handle = handle
    clearTimeout(handle.idle)
    if (run.interrupted || this.disposed) return this.finish(run)
    let routes = this.routes.get(client)
    if (!routes) this.routes.set(client, routes = new Map())
    routes.set(handle.threadId, run)
    const previous = handle.settings
    const plan = desired.mode === "plan"
    const updatePlan = plan !== handle.plan || (plan && (desired.model !== previous.model || desired.effort !== previous.effort))
    const permissionsChanged = desired.mode !== previous.mode || desired.sandboxReady !== previous.sandboxReady
    const policy = modePolicy(desired.mode, desired.sandboxReady)
    // Only on a switch to a workspace-write mode: a local config read, no model call.
    const workspaceWrite = permissionsChanged && policy.sandbox === "workspace-write"
      ? await client.request<{ config?: Record<string, unknown> }>("config/read", { includeLayers: false, cwd: desired.cwd }, { timeoutMs: 5_000 })
        .then((result) => result?.config?.sandbox_workspace_write, () => undefined)
      : undefined
    if (run.interrupted || this.disposed) return this.finish(run)
    run.quotaNotice = this.blockedByQuota(run.profile.id)
    if (run.quotaNotice) return this.finish(run)
    const { turn } = await client.request<{ turn: TurnInfo }>("turn/start", {
      threadId: handle.threadId,
      input,
      ...(run.userMessageId ? { clientUserMessageId: run.userMessageId } : {}),
      ...(desired.model === previous.model ? {} : { model: desired.model }),
      ...(desired.effort === previous.effort || !desired.effort ? {} : { effort: desired.effort }),
      ...(desired.cwd === previous.cwd ? {} : { cwd: desired.cwd }),
      ...(desired.fast === previous.fast ? {} : { serviceTier: desired.fast ? "priority" : null }),
      ...(!permissionsChanged ? {} : {
        sandboxPolicy: turnSandbox(desired.mode, desired.sandboxReady, workspaceWrite), approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: "user",
      }),
      ...(updatePlan ? {
        collaborationMode: {
          mode: plan ? "plan" : "default",
          settings: { model: desired.model, reasoning_effort: desired.effort ?? null, developer_instructions: null },
        },
      } : {}),
      ...(options.responseFormat?.type === "json" ? { outputSchema: options.responseFormat.schema } : {}),
    })
    if (run.finishing) return
    if (!turn?.id) throw new Error("Codex did not return a turn ID")
    handle.settings = desired
    handle.plan = plan
    const activityKey = run.sessionId ? `${run.profile.id}|${run.sessionId}` : undefined
    const owner = {}
    const translator: TurnTranslator = new TurnTranslator({
      threadId: handle.threadId,
      turnId: turn.id,
      ...(activityKey ? { onActivity: () => this.setActivity(activityKey, owner, translator.activity) } : {}),
    })
    if (activityKey) {
      // This turn's status replaces any earlier turn's (whose late updates are ignored).
      if (this.activity.has(activityKey)) this.setActivity(activityKey, null, [])
      this.activityOwners.set(activityKey, owner)
      run.activityOwner = owner
    }
    run.translator = translator
    run.turnId = turn.id
    this.recordDelivery(run, run.batchIds ?? (run.userMessageId ? [run.userMessageId] : []), "sentMessageIds")
    const rootTurnId = (turn as { rootTurnId?: unknown }).rootTurnId
    if (typeof rootTurnId === "string" && rootTurnId) run.rootTurnId = rootTurnId
    // Only a turn that is its own root was started by this chat. A steer can return a running turn
    // that another thread's send_input started (its root is that thread's): never trusted.
    if (!run.rootTurnId || run.rootTurnId === turn.id) run.chatRoots.add(turn.id)
    run.started.resolve(true)
    const early = run.early.splice(0)
    for (const { method, params, id } of early) {
      if (id !== undefined) {
        if (run.finishing || run.interrupted) this.rejectRequest(client, id, method, params)
        else this.handleRequest(run, id, method, params)
      } else if (!run.finishing) this.notification(run, method, params)
    }
    if (!run.finishing && turn.status !== "inProgress") void this.finish(run, turn)
    if (run.interrupted && !run.finishing) this.sendInterrupt(run)
    run.lastEventAt ??= Date.now()
    this.watchSilence(run)
  }

  /**
   * A turn Codex reports nothing for in a long while (a model polling a hung command, a stuck
   * request) is not stopped: its reply gets a notice saying what runs and how to get Codex back.
   * Waiting on the user (an approval, an OpenCode tool) isn't silence.
   */
  private watchSilence(run: Run): void {
    clearTimeout(run.silenceTimer)
    if (run.finishing || this.disposed) return
    const limit = this.options.silenceNoticeMs ?? SILENCE_NOTICE_MS
    // A sleep Codex announced counts from its end.
    const since = () => Math.max(run.lastEventAt ?? Date.now(), run.sleepingUntil ?? 0)
    const silent = Date.now() - since()
    run.silenceTimer = setTimeout(() => {
      run.silenceTimer = undefined
      if (run.finishing || run.interrupted) return
      const quiet = Date.now() - since()
      if (quiet >= limit && !run.silenceNoticed && !run.approvals.size && !run.pendingTools.size && (run.step || run.detached || run.deliveredTools.size)) {
        run.silenceNoticed = true
        for (const part of run.translator?.finish() ?? []) this.emit(run, part)
        const chatKey = `${run.profile.id}|${run.sessionId}`
        const running = [...this.commands.values()].filter((watch) => watch.chatKey === chatKey).flatMap((watch) => [...watch.items.values()].filter((item) => !item.subagent))
        this.localText(run, silenceNotice(quiet, running))
      }
      this.watchSilence(run)
    }, Math.max(limit - silent, Math.min(limit, 30_000)))
    run.silenceTimer.unref?.()
  }

  /**
   * The session note after the developer instructions the user configured in Codex, which the
   * note would otherwise replace. When they can't be read, no note: theirs stay in effect.
   */
  private async withConfiguredInstructions(client: AppServerClient, cwd: string, note: string | undefined): Promise<string | undefined> {
    if (!note) return undefined
    try {
      const result = await client.request<{ config?: { developer_instructions?: string | null } }>("config/read", { includeLayers: false, cwd }, { timeoutMs: 5_000 })
      if (!result?.config) return undefined
      const configured = result.config.developer_instructions
      return typeof configured === "string" && configured.trim() ? `${configured}\n\n${note}` : note
    } catch {
      return undefined
    }
  }

  private async resolveThread(run: Run, client: AppServerClient, desired: TurnSettings, codeMode: boolean, options: LanguageModelV3CallOptions): Promise<Handle> {
    const existing = this.handles.get(run.key)
    run.toolNames = run.stored?.toolNames
    if (existing?.client === client && existing.threadId === run.stored?.threadId) return existing
    const compactAt = autoCompactLimit(desired.contextWindow)
    const settings = {
      model: desired.model, cwd: desired.cwd, approvalsReviewer: "user", ...modePolicy(desired.mode, desired.sandboxReady),
      // null clears the tier (standard speed); "priority" is Fast. Never a made-up tier id.
      serviceTier: desired.fast ? "priority" : null,
      config: {
        model_reasoning_summary: "auto", ...(desired.effort ? { model_reasoning_effort: desired.effort } : {}),
        ...(compactAt ? { model_auto_compact_token_limit: compactAt } : {}),
      },
    }
    let response: ThreadStartResponse & { initialTurnsPage?: { data: TurnInfo[] } | null; collaborationMode?: { mode: string } }
    if (run.stored) {
      const note = await this.withConfiguredInstructions(client, desired.cwd, threadNote(run.sessionId, run.stored.toolNames))
      response = await client.request("thread/resume", {
        ...settings, threadId: run.stored.threadId, excludeTurns: true, ...(note ? { developerInstructions: note } : {}),
        initialTurnsPage: { limit: 1, itemsView: "notLoaded" },
      })
      if (response.thread?.id !== run.stored.threadId) throw new Error("Codex resumed a different thread ID")
      const latest = response.initialTurnsPage?.data?.[0]
      if (latest && latest.id !== run.stored.lastTurnId) {
        this.localText(run, "Continued in Codex since your last message; Codex has that context.", "reasoning")
      }
    } else {
      const tools = run.sessionId && codeMode ? snapshotTools(options.tools) : undefined
      const note = await this.withConfiguredInstructions(client, desired.cwd, threadNote(run.sessionId, tools?.names))
      response = await client.request("thread/start", {
        ...settings, ephemeral: !run.sessionId, ...(tools?.spec ? { dynamicTools: [tools.spec] } : {}),
        ...(note ? { developerInstructions: note } : {}),
      })
      if (!response.thread?.id) throw new Error("Codex did not return a thread ID")
      if (run.sessionId) {
        run.toolNames = tools?.names
        run.stored = { threadId: response.thread.id, codeMode, ...(tools ? { toolNames: tools.names } : {}) }
        await this.threads.set(run.profile.id, run.sessionId, run.stored)
      }
    }
    const handle: Handle = {
      client, threadId: response.thread.id, settings: desired, ephemeral: !run.sessionId, plan: response.collaborationMode?.mode === "plan",
    }
    if (run.sessionId) this.handles.set(run.key, handle)
    return handle
  }

  /**
   * A chat's subagent lineage, kept across its turns (a chat is one Codex thread, and its
   * subagents can be reused in later messages): spawned threads, its root turns, and the subagent
   * turns those roots own while they run. In memory only, bounded, dropped on reset and delete; a
   * chat without a session gets its own throwaway sets.
   */
  private lineageOf(key: string, sessionId: string | undefined): Lineage {
    const fresh = () => ({ childParents: new Map<string, string>(), spawnedChildren: new BoundedSet<string>(MAX_LINEAGE), chatRoots: new BoundedSet<string>(MAX_LINEAGE), ownedChildTurns: new BoundedSet<string>(MAX_LINEAGE),
      foreignChildTurns: new BoundedSet<string>(MAX_LINEAGE), endedChildren: new BoundedSet<string>(MAX_LINEAGE) })
    if (!sessionId) return fresh()
    const known = this.chatLineage.get(key)
    if (known) return known
    const created = fresh()
    this.chatLineage.set(key, created)
    return created
  }

  private addChild(lineage: Lineage, threadId: string, parentId: string): void {
    lineage.spawnedChildren.add(threadId)
    if (lineage.childParents.has(threadId)) return
    lineage.childParents.set(threadId, parentId)
    if (lineage.childParents.size > MAX_LINEAGE) lineage.childParents.delete(lineage.childParents.keys().next().value!)
  }

  private spawned(run: Run, threadId: string): boolean {
    return threadId === run.handle?.threadId || run.spawnedChildren.has(threadId)
  }

  private dispatch(run: Run, method: string, params: any): void {
    run.lastEventAt = Date.now()
    run.silenceNoticed = false
    if (params?.item?.type === "sleep" && (method === "item/started" || method === "item/completed")) {
      const ms = Number(params.item.durationMs)
      run.sleepingUntil = method === "item/started" && Number.isFinite(ms) && ms > 0 ? Date.now() + ms : undefined
    }
    if (!run.turnId) run.early.push({ method, params })
    else this.notification(run, method, params)
  }

  /**
   * A thread spawned by a thread a turn follows (lineage from Codex itself) is its subagent: its name
   * is learned first, then its held events replay. Lineage whose parent isn't known yet is held too.
   */
  private lineage(client: AppServerClient, params: any): void {
    const thread = params?.thread
    const parentId = thread?.parentThreadId
    if (typeof thread?.id !== "string" || !thread.id || typeof parentId !== "string" || !parentId) return
    const parent = this.routes.get(client)?.get(parentId)
    if (!parent || parent.finishing) {
      // Started by a subagent no turn follows any more (see followAgents).
      const watch = [...this.commands.values()].find((entry) => entry.client === client && entry.threadId === parentId && entry.items.has(AGENT_ITEM))
      const name = [thread.agentNickname, thread.agentRole, thread.name].find((value) => typeof value === "string" && value)
      if (watch) this.followSpawned(watch, thread.id, name)
    }
    if (!parent) return this.hold(client, "thread/started", { threadId: parentId, thread: slimThread(thread) })
    if (parent.finishing) return
    if (this.spawned(parent, parentId)) {
      this.addChild(parent, thread.id, parentId)
      parent.newChildren.add(thread.id)
    }
    this.dispatch(parent, "thread/started", { threadId: thread.id, thread: slimThread(thread) })
    this.adoptChild(parent, client, thread.id)
  }

  /**
   * Keeps an unrouted thread's turn and item events briefly (only what the live status needs), in
   * case a turn adopts the thread; bounded per server and swept once stale.
   */
  private hold(client: AppServerClient, method: string, params: any): void {
    const threadId = params?.threadId
    if (typeof threadId !== "string" || !threadId || this.active.size === 0) return
    if (method !== "thread/started" && !HELD_METHODS.has(method)) return
    if (method === "turn/completed") this.dropRequests(client, (r) => r.threadId === threadId && r.turnId === params.turn?.id, true)
    const now = Date.now()
    const held = (this.held.get(client) ?? []).filter((event) => now - event.at < HELD_EVENT_MS)
    let kept = method === "thread/started" ? params : slimEvent(params)
    // The exact item an approval request may refer to (commands, file changes): kept apart from the
    // projection, few and bounded, so a held request gets the same context it would have live.
    const item = params.item
    if (method === "item/started" && (item?.type === "commandExecution" || item?.type === "fileChange") &&
        held.filter((event) => event.params?.approvalItem).length < MAX_HELD_APPROVAL_ITEMS &&
        JSON.stringify(item).length <= MAX_HELD_APPROVAL_BYTES) kept = { ...kept, approvalItem: item }
    held.push({ threadId, method, params: kept, at: now })
    if (held.length > MAX_HELD_EVENTS) held.splice(0, held.length - MAX_HELD_EVENTS)
    this.held.set(client, held)
    this.scheduleSweep()
  }

  private scheduleSweep(): void {
    if (!this.heldSweep) {
      this.heldSweep = setTimeout(() => {
        this.heldSweep = undefined
        const at = Date.now()
        for (const [key, events] of this.held) {
          const fresh = events.filter((event) => at - event.at < HELD_EVENT_MS)
          if (fresh.length) this.held.set(key, fresh)
          else this.held.delete(key)
        }
        if (this.held.size && !this.disposed) this.scheduleSweep()
      }, HELD_EVENT_MS)
      this.heldSweep.unref?.()
    }
  }

  private routeRequest(run: Run, client: AppServerClient, id: RequestId, method: string, params: any): void {
    if (run.interrupted || run.finishing) this.rejectRequest(client, id, method, params)
    else if (!run.turnId) run.early.push({ method, params, id })
    else this.handleRequest(run, id, method, params)
  }

  private holdRequest(client: AppServerClient, id: RequestId, method: string, params: any): void {
    const threadId = params?.threadId
    const held = this.heldRequests.get(client) ?? []
    if (typeof threadId !== "string" || !threadId || this.active.size === 0 || this.disposed || held.length >= MAX_HELD_REQUESTS) {
      return this.rejectRequest(client, id, method, params)
    }
    const request: HeldRequest = {
      threadId, turnId: params.turnId, id, method, params, at: Date.now(),
      timer: setTimeout(() => {
        if (this.takeRequests(client, (r) => r === request).length) this.rejectRequest(client, id, method, params)
      }, this.options.heldRequestMs ?? HELD_REQUEST_MS),
    }
    request.timer.unref?.()
    held.push(request)
    this.heldRequests.set(client, held)
  }

  /** Routes a subagent thread to the turn that follows it, replaying its held events. */
  private adoptChild(run: Run, client: AppServerClient, threadId: string): void {
    const routes = this.routes.get(client)
    if (!routes || routes.has(threadId)) return
    routes.set(threadId, run)
    run.children.set(threadId, undefined)
    this.replayEvents(run, client, threadId)
    // A subagent of this chat already working in a turn it owns (e.g. reused from an earlier
    // message): its waiting requests for that turn go ahead, after the replayed batch.
    if (run.spawnedChildren.has(threadId)) {
      const turns = new Set((this.heldRequests.get(client) ?? []).filter((r) => r.threadId === threadId).map((r) => r.turnId))
      for (const turnId of turns) {
        if (typeof turnId === "string" && run.ownedChildTurns.has(`${threadId}\0${turnId}`)) queueMicrotask(() => this.releaseRequests(run, threadId, turnId))
      }
    }
  }

  /** Removes and returns the held requests that match (their timers stopped). */
  private takeRequests(client: AppServerClient, match: (request: HeldRequest) => boolean): HeldRequest[] {
    const list = this.heldRequests.get(client)
    if (!list) return []
    const taken = list.filter(match)
    if (!taken.length) return []
    const rest = list.filter((request) => !match(request))
    if (rest.length) this.heldRequests.set(client, rest)
    else this.heldRequests.delete(client)
    for (const request of taken) clearTimeout(request.timer)
    return taken
  }

  /**
   * A subagent turn whose root is this run's turn started: its held requests (for that turn, made
   * during this run) take the normal checks. Being named in a collab item doesn't prove ownership;
   * Codex's root turn does.
   */
  private releaseRequests(run: Run, threadId: string, turnId: unknown): void {
    const client = run.handle?.client
    if (!client || typeof turnId !== "string") return
    if (!run.spawnedChildren.has(threadId) || !run.ownedChildTurns.has(`${threadId}\0${turnId}`)) return
    for (const request of this.takeRequests(client, (r) => r.threadId === threadId && r.turnId === turnId && r.at >= run.createdAt)) {
      if (run.interrupted || run.finishing) this.rejectRequest(client, request.id, request.method, request.params)
      else this.handleRequest(run, request.id, request.method, request.params)
    }
  }

  /** A held request's turn ended, or Codex resolved it: it can't be answered any more. */
  private dropRequests(client: AppServerClient, match: (request: HeldRequest) => boolean, answer: boolean): void {
    for (const request of this.takeRequests(client, match)) {
      if (answer) this.rejectRequest(client, request.id, request.method, request.params)
    }
  }

  private replayEvents(run: Run, client: AppServerClient, threadId: string): void {
    const held = this.held.get(client)
    if (!held?.some((event) => event.threadId === threadId)) return
    const now = Date.now()
    this.held.set(client, held.filter((event) => event.threadId !== threadId))
    for (const event of held) {
      if (event.threadId !== threadId || now - event.at >= HELD_EVENT_MS || event.at < run.createdAt || run.finishing) continue
      // Held lineage names a grandchild of this thread; anything else is this thread's own event.
      if (event.method === "thread/started") this.lineage(client, event.params)
      else this.dispatch(run, event.method, event.params)
    }
  }

  private notification(run: Run, method: string, params: any) {
    const root = run.handle?.threadId
    const threadId = params.threadId as string
    const child = threadId !== root
    if (method === "serverRequest/resolved") {
      const client = run.handle?.client
      if (client) this.dropRequests(client, (r) => r.threadId === threadId && r.id === params.requestId, false)
      if (run.approvals.get(params.requestId)?.threadId === threadId) this.withdrawApproval(run, params.requestId, false)
      if (run.pendingTools.get(params.requestId)?.threadId === threadId) this.completeTool(run, params.requestId, undefined, false)
      return
    }
    if (method === "thread/started") {
      if (child) for (const part of run.translator?.noteChildEvent(threadId, method, params) ?? []) this.emit(run, part)
      return
    }
    const turnId = params.turnId ?? params.turn?.id
    if (child && run.children.has(threadId) && typeof turnId === "string" &&
        (method === "turn/started" || !run.children.get(threadId))) run.children.set(threadId, turnId)
    if (turnId !== (child ? run.children.get(threadId) : run.turnId) && method !== "thread/settings/updated") return
    // Threads this item names as subagents; adopted after the item is handled, so that replayed
    // early child events find what the parent item says about them (name, task).
    let adopt: string[] = []
    if ((method === "item/started" || method === "item/completed") && run.handle) {
      const observed = params.item
      const childIds = observed?.type === "collabAgentToolCall" ? observed.receiverThreadIds
        : observed?.type === "subAgentActivity" ? [observed.agentThreadId] : undefined
      if (Array.isArray(childIds)) adopt = childIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      // Spawn lineage: only a thread this chat owns can spawn one of its subagents, only in its
      // current turn, and only Codex's own spawn reports count (their thread id is Codex's).
      const spawner = child ? this.spawned(run, threadId) : true
      const current = params.turnId === (child ? run.children.get(threadId) : run.turnId)
      if (spawner && current && spawnedThreads(method, observed)) for (const id of adopt) this.addChild(run, id, threadId)
    }
    try {
      this.handleNotification(run, method, params, threadId, child)
    } finally {
      const client = run.handle?.client
      if (client) for (const id of adopt) this.adoptChild(run, client, id)
    }
  }

  private handleNotification(run: Run, method: string, params: any, threadId: string, child: boolean): void {
    // A held (projected) event's approval context is only its exact item, kept apart.
    const approvalItem = params.held ? params.approvalItem : params.item
    if (method === "item/started" && (approvalItem?.type === "commandExecution" || approvalItem?.type === "fileChange")) {
      run.approvalItems.set(`${threadId}\0${params.turnId}\0${approvalItem.id}`, approvalItem)
    } else if (method === "item/completed") run.approvalItems.delete(`${threadId}\0${params.turnId}\0${params.item?.id}`)
    if (child) {
      // A subagent's own turns and items: its start/finish lines and live status only.
      for (const part of run.translator?.noteChildEvent(threadId, method, params) ?? []) this.emit(run, part)
      // Its commands, from events held until the chat adopted it (live ones were followed as they came).
      if (params.held) {
        const watch = () => this.commands.get(`${run.profile.id}\0${threadId}`)
        if (method === "item/started" && params.item?.type === "commandExecution") this.trackCommand(run, threadId, params.item)
        else if (method === "item/completed" && params.item?.type === "commandExecution") {
          const known = watch()
          if (known) this.commandEnded(known, params.item.id, params.item)
        } else if (method === "turn/completed") {
          const known = watch()
          if (known) this.threadTurn(known, false)
        }
      }
      const root = params.turn?.rootTurnId
      if (method === "turn/started" && typeof root === "string" && root && !run.chatRoots.has(root)) run.foreignChildTurns.add(`${threadId}\0${params.turn?.id}`)
      if (method === "turn/started" && params.turn?.status !== "completed" && typeof root === "string" && root &&
          run.chatRoots.has(root) && typeof params.turn?.id === "string") {
        const turnId = params.turn.id
        run.ownedChildTurns.add(`${threadId}\0${turnId}`)
        // After the rest of the batch (a replay or the early queue), so the items they refer to are known.
        queueMicrotask(() => this.releaseRequests(run, threadId, turnId))
      }
      if (method === "turn/completed") {
        run.ownedChildTurns.delete(`${threadId}\0${params.turn?.id}`)
        run.foreignChildTurns.delete(`${threadId}\0${params.turn?.id}`)
        run.endedChildren.add(threadId)
        const client = run.handle?.client
        if (client) this.dropRequests(client, (r) => r.threadId === threadId && r.turnId === params.turn?.id, true)
        for (const key of run.approvalItems.keys()) if (key.startsWith(`${threadId}\0${params.turn?.id}\0`)) run.approvalItems.delete(key)
        for (const [id, pending] of run.approvals) if (pending.threadId === threadId) this.withdrawApproval(run, id, true)
        for (const [id, pending] of run.pendingTools) if (pending.threadId === threadId) this.completeTool(run, id, pending.cancel("The Codex child turn ended."))
      }
      return
    }
    if (method === "error" && params.willRetry !== true && usageRejected(params.error?.codexErrorInfo, params.error?.message)) {
      // The terminal notification precedes turn/completed. Emit a single local notice at finish.
      run.quotaNotice = this.rejectQuota(run.profile.id, params.error?.message)
      return
    }
    if (method === "thread/tokenUsage/updated") {
      const usage = params.tokenUsage as ThreadTokenUsage | undefined
      if (usage?.last) {
        run.outputTokens = (run.outputTokens ?? 0) + usage.last.outputTokens
        run.reasoningTokens = (run.reasoningTokens ?? 0) + usage.last.reasoningOutputTokens
        // Only a model request's usage is the context size: not a compaction's own request (the old
        // context) nor Codex's recomputed snapshot, which has no input tokens.
        if (!run.compacting && usage.last.inputTokens > 0) {
          run.usage = usage.last
          run.usageFresh = true
        }
      }
      if (usage?.modelContextWindow && run.handle) this.options.modelContext?.(run.profile, run.handle.settings.model, usage.modelContextWindow)
      // Codex reports a request's usage once its tool calls returned: commands still running are
      // in the background now, and no longer hold the step.
      for (const part of run.translator?.requestDone() ?? []) this.emit(run, part)
      if (run.handOverDue && !run.translator?.hasOpenTools()) this.handOver(run)
    } else if (method === "turn/completed") {
      void this.finish(run, params.turn)
    } else if (params.item?.type === "dynamicToolCall" && params.item.namespace === TOOL_NAMESPACE) {
      // Shown as OpenCode tool calls by the bridge itself (see scheduleToolFlush).
    } else {
      if (params.item?.type === "contextCompaction") {
        // The context size is unknown until the next model request after it reports it.
        run.compacting = method === "item/started"
        run.usage = undefined
        run.usageFresh = false
        if (method === "item/completed") {
          run.sizeCap = undefined
          run.compactedSinceReport = true
          this.noteCompacted(run)
        }
      }
      for (const part of run.translator?.handle(method, params) ?? []) {
        if (part.type === "error") run.errorReported = true
        this.emit(run, part)
      }
      if (run.handOverDue && !run.translator?.hasOpenTools()) this.handOver(run)
    }
    if (run.toolStepDue) this.endToolStep(run)
  }

  private approve(run: Run, id: RequestId, method: ApprovalMethod, raw: unknown): void {
    const client = run.handle?.client
    if (!client || run.approvals.has(id)) return
    const params = record(raw) ?? {}
    const { sessionId } = run
    const { assertPermission } = this.options
    const threadId = typeof params.threadId === "string" ? params.threadId : ""
    const ownerTurn = threadId === run.handle?.threadId ? run.turnId : run.children.get(threadId)
    const item = typeof params.itemId === "string" ? run.approvalItems.get(`${threadId}\0${params.turnId}\0${params.itemId}`) : undefined
    const approval = ownerTurn && (params.turnId === ownerTurn ||
      (method === "mcpServer/elicitation/request" && params.turnId == null)) ? approvalFor(method, params, item) : undefined
    if (!sessionId) {
      client.respond(id, approvalReply(method, params, "decline"))
      return
    }
    this.ask({
      client, sessionId, agent: run.agent, approvals: run.approvals, id, method, params, threadId, turnId: ownerTurn, approval,
      form: (reply) => {
        const question = method === "item/tool/requestUserInput" ? nativeQuestions(params.questions)
          : params.mode === "form" || params.mode === "openai/form" || params.mode === "openaiForm" ? mcpQuestions(params.requestedSchema)
          : undefined
        if (!question || !run.tools?.has("question")) return
        return () => {
          reply()
          this.enqueueTool(run, id, {
            threadId, callId: `codex-question-${randomUUID()}`, toolName: "question", input: { questions: question.questions },
            resolve: question.reply, cancel: () => approvalReply(method, params, "cancel"),
          })
        }
      },
      reject: () => this.interrupt(run),
    })
  }

  /**
   * Asks the user for an approval Codex requested, through OpenCode's permissions, and answers
   * Codex. `form` shows a request that is a question instead (undefined: it can't be shown);
   * `reject` is a plain Reject, which stops whatever asked.
   */
  private ask(request: {
    client: AppServerClient; sessionId: string; agent?: string; approvals: Map<RequestId, PendingApproval>
    id: RequestId; method: ApprovalMethod; params: Record<string, unknown>; threadId: string; turnId?: string
    approval: ReturnType<typeof approvalFor>
    form: (take: () => void) => (() => void) | undefined
    reject: () => void
  }): void {
    const { client, sessionId, id, method, params, threadId, turnId: ownerTurn, approval } = request
    if (request.approvals.has(id)) return
    const { assertPermission } = this.options
    if (!assertPermission || !approval || (method === "item/permissions/requestApproval" && typeof params.itemId !== "string")) {
      client.respond(id, approvalReply(method, params, "decline"))
      return
    }
    const approvalId = randomUUID()
    const pending: PendingApproval = { approvalId, threadId, method, params, owner: request.approvals }
    request.approvals.set(id, pending)
    const open = () => pending.owner.get(id) === pending
    // Its subagent outlived the turn it asked in.
    const moved = () => pending.owner !== request.approvals
    const answer = (decision: Decision, reply: unknown = approvalReply(method, params, decision)) => {
      if (!open()) return
      pending.owner.delete(id)
      client.respond(id, reply)
    }
    void (async () => {
      for (const { action, resources, save: canSave } of approval.requirements) {
        if (!open()) return
        const save = canSave === false ? [] : resources.filter((resource) => !/[*?]/.test(resource))
        const source = randomUUID()
        await assertPermission({
          sessionID: sessionId, agent: request.agent, action, resources,
          ...(save.length ? { save } : {}),
          metadata: { ...approval.metadata, codexApprovalId: approvalId },
          source: { type: "tool", messageID: `codex-approval-${source}`, id: source },
        })
      }
      if (!open()) return
      // A form with nothing to fill in is a plain approval (Codex asks for MCP tool calls this
      // way): the codex.mcp permission just granted is the answer.
      if (method === "mcpServer/elicitation/request" && emptyForm(params)) {
        answer("accept", { action: "accept", content: {}, _meta: null })
        return
      }
      if (method === "item/tool/requestUserInput" || method === "mcpServer/elicitation/request") {
        const show = moved() ? undefined : request.form(() => pending.owner.delete(id))
        if (show) return show()
        if (method === "mcpServer/elicitation/request") {
          if (params.mode !== "url" || typeof params.url !== "string" || !/^https:\/\//i.test(params.url)) {
            answer("decline")
            return
          }
        }
      }
      answer("accept")
    })().catch((error: unknown) => {
      const outcome = record(error)
      const stillPending = open()
      const declined = outcome?._tag === "Tool.Error"
      answer(declined ? "decline" : "cancel")
      if (stillPending && !declined) {
        const watch = moved() ? [...this.commands.values()].find((entry) => entry.client === client && entry.threadId === threadId) : undefined
        if (!moved()) request.reject()
        else if (watch) void this.stopAgent(watch)
      }
      if (stillPending && declined && typeof outcome?.message === "string" && outcome.message.trim() && ownerTurn) {
        void client.request("turn/steer", {
          threadId, expectedTurnId: ownerTurn, input: [textInput(`OpenCode declined the request: ${outcome.message}`)],
        }, { timeoutMs: 5_000 }).catch(() => {})
      }
    })
  }

  private withdrawApproval(run: Run, id: RequestId, respond: boolean) {
    const pending = run.approvals.get(id)
    if (!pending) return
    run.approvals.delete(id)
    if (respond) run.handle?.client.respond(id, approvalReply(pending.method, pending.params, "cancel"))
    if (run.sessionId) void this.options.cancelPermission?.(run.sessionId, pending.approvalId).catch(() => {})
  }

  private emit(run: Run, part: Part) {
    const push = (value: Part) => {
      if (run.step) this.enqueue(run, value)
      else if (run.deliveredTools.size > 0 || run.detached) {
        const terminal = value.type === "finish" || value.type === "error"
        const size = JSON.stringify(value).length
        if (terminal || run.bufferedSize + size <= MAX_BUFFERED_TOOL_STEP) {
          run.buffered.push(value)
          run.bufferedSize += size
        } else if (!run.interrupted && !run.finishing) {
          run.buffered.push({ type: "error", error: new Error("Buffered Codex output exceeded the tool-step limit") })
          this.interrupt(run)
        }
      }
    }
    if ("providerMetadata" in part || !["error", "raw", "response-metadata", "stream-start"].includes(part.type)) {
      const { codexPhase, ...metadata } = ("providerMetadata" in part ? part.providerMetadata : undefined) ?? {}
      const own = metadata[run.profile.id]
      // A text part's Codex phase goes under the profile's own metadata (OpenCode's native.phase).
      const phase = typeof codexPhase?.phase === "string" ? { phase: codexPhase.phase } : {}
      push({ ...part, providerMetadata: { ...metadata, [run.profile.id]: { ...own, ...phase, codexMultiuser: true } } } as Part)
    } else push(part)
  }

  /** Hands a part to the open step. A stream OpenCode already closed or cancelled takes nothing more: the step is left behind. */
  private enqueue(run: Run, part: Part) {
    const step = run.step
    if (!step) return
    try {
      for (const out of this.quietStop(run, step, part)) step.controller.enqueue(out)
      if (isVisiblePart(part)) {
        step.shown = true
        if (run.handOverOnOutput) {
          run.handOverOnOutput = false
          // Once what is being shown now is out.
          queueMicrotask(() => { if (run.step === step) this.handOver(run) })
        }
      }
      if ((part.type === "tool-call" || ((part.type === "text-delta" || part.type === "reasoning-delta") && part.delta.trim())) &&
          part.providerMetadata?.[run.profile.id]?.codexLocal !== true) run.hasRealReply = true
    } catch {
      step.cleanupAbort()
      if (run.step === step) run.step = undefined
    }
  }

  /**
   * OpenCode answers a step that showed nothing with "Your previous response had no visible output"
   * and asks the model again (a duplicate reply); 2.7 does so for "tool-calls" without calls too, and
   * fails the run at the third in a row. Such a step the plugin ends itself (a turn Codex didn't run,
   * the turn's end alone in the step after a hand-over) gets an invisible text first, marked as the
   * plugin's own. A Codex answer that is empty on its own stays empty (and gets OpenCode's nudge).
   */
  private quietStop(run: Run, step: Step, part: Part): Part[] {
    if (part.type !== "finish" || part.finishReason.unified !== "stop" || step.shown) return [part]
    if (!step.afterSteer && !run.quietFinish) return [part]
    const id = randomUUID()
    const providerMetadata = { [run.profile.id]: { codexLocal: true } }
    return [
      { type: "text-start", id, providerMetadata },
      { type: "text-delta", id, delta: QUIET_TEXT, providerMetadata },
      { type: "text-end", id, providerMetadata },
      part,
    ]
  }

  private localText(run: Run, text: string, type: "text" | "reasoning" = "text") {
    const id = randomUUID()
    const providerMetadata = { [run.profile.id]: { codexLocal: true } }
    this.emit(run, { type: `${type}-start`, id, providerMetadata })
    this.emit(run, { type: `${type}-delta`, id, delta: text, providerMetadata })
    this.emit(run, { type: `${type}-end`, id, providerMetadata })
  }

  private localReply(profile: ProfileInfo, text: string, raw?: string) {
    const id = randomUUID()
    const providerMetadata = { [profile.id]: { codexLocal: true, codexMultiuser: true } }
    const stream = new ReadableStream<Part>({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({ type: "text-start", id, providerMetadata })
        controller.enqueue({ type: "text-delta", id, delta: text, providerMetadata })
        controller.enqueue({ type: "text-end", id, providerMetadata })
        controller.enqueue({
          type: "finish",
          usage: usageFor(),
          finishReason: { unified: "stop", raw },
          providerMetadata: marker(profile.id),
        })
        controller.close()
      },
    })
    return { stream }
  }

  private finish(run: Run, turn?: TurnInfo, error?: unknown): Promise<void> {
    if (run.finishing) return Promise.resolve()
    run.finishing = true
    this.followAgents(run)
    run.started.resolve(false)
    run.stopped.abort()
    // After a continuation already attached (its messages become the follow-up: steering fails
    // from here on); one attaching later finds the run finalized.
    return this.serial(run, () => this.finalize(run, turn, error))
  }

  private async finalize(run: Run, turn?: TurnInfo, error?: unknown): Promise<void> {
    const failure = turn?.error ?? (error instanceof AppServerError ? record(error.data) : undefined)
    const message = failure?.message ?? (error instanceof Error ? error.message : undefined)
    if (!run.quotaNotice && (error || turn?.status === "failed") && usageRejected(failure?.codexErrorInfo, message)) {
      run.quotaNotice = this.rejectQuota(run.profile.id, message)
    }
    run.cleanEnd = !run.quotaNotice && !error && turn?.status === "completed" && !run.interrupted
    const next = run.cleanEnd && run.followUp
    const hold = !next && this.holdForCommands(run)
    // Stop came while the turn was ending: nothing of it goes on.
    const stoppedLate = () => run.stoppedLate || !!run.step?.options.abortSignal?.aborted
    // Everything up to the cleanup below may fail (a stream gone, a store error): the run still ends.
    const handle = run.handle
    try {
      // An accepted steer may be acknowledged just as the turn completes.
      if (run.steered.size) await Promise.allSettled(run.steered.values())
      if (run.deliveryWrite) await run.deliveryWrite
      if (run.quotaNotice && run.turnId) {
        // The rejected turn didn't use either its initial batch or the steers it accepted.
        const rejected = new Set(run.batchIds ?? (run.userMessageId ? [run.userMessageId] : []))
        for (const id of run.steeredIds) rejected.add(id)
        const sent = this.sentMessages.get(run.key)
        const steered = this.steeredMessages.get(run.key)
        for (const id of rejected) {
          sent?.delete(id)
          steered?.delete(id)
        }
        if (run.stored) run.stored = {
          ...run.stored,
          sentMessageIds: run.stored.sentMessageIds?.filter((id) => !rejected.has(id)),
          steeredMessageIds: run.stored.steeredMessageIds?.filter((id) => !rejected.has(id)),
        }
      }
      clearTimeout(run.interruptTimer)
      clearTimeout(run.silenceTimer)
      clearTimeout(run.toolFlush)
      if (handle) this.routes.get(handle.client)?.delete(handle.threadId)
      if (handle) for (const id of run.children.keys()) this.routes.get(handle.client)?.delete(id)
      for (const id of run.approvals.keys()) this.withdrawApproval(run, id, true)
      for (const request of run.early.splice(0)) {
        if (request.id !== undefined && handle) this.rejectRequest(handle.client, request.id, request.method, request.params)
      }
      for (const [id, pending] of run.pendingTools) this.completeTool(run, id, pending.cancel("The Codex turn ended."))
      // Subagents this turn still follows: a line saying so, and out of the live status.
      const ended = run.translator?.endTurn() ?? []
      const activityKey = run.sessionId ? `${run.profile.id}|${run.sessionId}` : undefined
      if (activityKey && run.activityOwner && this.activityOwners.get(activityKey) === run.activityOwner) this.activityOwners.delete(activityKey)
      if (run.step || run.deliveredTools.size || run.detached) {
        for (const part of ended) this.emit(run, part)
        for (const part of run.translator?.finish() ?? []) this.emit(run, part)
        // Side questions delivered into this turn: their answers before its end, or a note. After
        // Stop, only answers already in (Stop isn't held up for them).
        const sideDeadline = Date.now() + (run.interrupted ? 0 : SIDE_WAIT_MS)
        for (const entry of run.sides ?? []) {
          if (entry.shown) continue
          const text = await settleWithin(entry.answer, Math.max(0, sideDeadline - Date.now()))
          if (entry.shown || (text === undefined && run.interrupted)) continue
          entry.shown = true
          this.localText(run, sideAnswerText(entry.question, text ?? SIDE_LATE))
        }
        const info = turn?.error?.codexErrorInfo
        if (info === "unauthorized") this.options.unauthorized?.(run.profile)
        if (run.quotaNotice) this.localText(run, run.quotaNotice)
        else if (error || (turn?.status === "failed" && !run.errorReported)) {
          const message = turn?.error?.message ?? (error instanceof Error ? error.message : "Codex turn failed")
          this.emit(run, { type: "error", error: new Error(redactSecrets(message)) })
        }
        run.quietFinish = !turn && !error && !run.quotaNotice
        if (!next && !hold) this.emit(run, {
          type: "finish", usage: this.stepUsage(run),
          finishReason: run.quotaNotice
            ? { unified: run.subagent ? "error" : "stop", raw: "rate_limited" }
            : { unified: info === "contextWindowExceeded" ? "length" : error || turn?.status === "failed" ? "error" : "stop", raw: turn?.status },
        })
      }
      // The started turn ID also counts when no turn/completed came (crash, abandoned turn): it is
      // now the thread's newest turn, so the next resume must not report it as made elsewhere.
      const lastTurnId = turn?.id ?? run.turnId
      if (run.sessionId && run.stored && lastTurnId && handle) {
        // Only a completed turn consumes the user message: a retry after a failed or interrupted
        // turn must start a new turn instead of being skipped as already sent.
        const completed = !run.quotaNotice && turn?.status === "completed"
        // Named after the first completed turn, not the first turn: a failed first turn still
        // leaves the thread to be named on the retry.
        let named = threadNamed(run.stored)
        if (!named && run.title && completed && !handle.client.closed) {
          named = await handle.client.request("thread/name/set", { threadId: handle.threadId, name: run.title }, { timeoutMs: 5_000 })
            .then(() => true, (error: unknown) => { this.options.onBackgroundError?.(error); return false })
        }
        await this.threads.set(run.profile.id, run.sessionId, {
          ...run.stored, lastTurnId,
          ...(run.cleanEnd && run.hasRealReply ? {
            sentMessageIds: run.batchIds ?? (run.userMessageId ? [run.userMessageId] : []),
            steeredMessageIds: [...run.steeredIds],
          } : {}),
          ...(named ? { named: true } : {}),
          ...(completed ? {
            lastUserMessageId: run.userMessageId,
            lastCoveredUserMessageId: run.lastCoveredUserId ?? run.userMessageId,
            handoffCheckpoint: run.handoffCheckpoint ?? run.stored.handoffCheckpoint,
          } : {}),
        })
      }
    } catch (error) {
      this.options.onBackgroundError?.(error)
    } finally {
      if (handle && !handle.client.closed) {
        if (handle.ephemeral) await this.unsubscribeThread(handle)
        else if (this.handles.get(run.key) === handle) {
          const idle = () => {
            if (this.active.has(run.key) || this.handles.get(run.key) !== handle) return
            // Commands still run in it, or subagents it started work: Codex reports to a subscribed client only.
            if (run.sessionId && this.chatCommandsRunning(run.profile.id, run.sessionId)) {
              handle.idle = setTimeout(idle, THREAD_IDLE_MS)
              handle.idle.unref?.()
              return
            }
            this.handles.delete(run.key)
            void this.unsubscribeThread(handle)
          }
          handle.idle = setTimeout(idle, THREAD_IDLE_MS)
          handle.idle.unref?.()
        }
      }
      if (this.active.get(run.key) === run) this.active.delete(run.key)
      // A note the turn couldn't carry goes back; a waiting one wakes the chat now, unless the
      // turn was stopped (Stop, Reset, deleting the chat): the next turn carries it.
      if (run.wakeNote && (!run.turnId || run.quotaNotice)) this.restoreWake(run.wakeNote)
      if (run.sessionId && !run.interrupted && !run.stoppedLate && !run.quotaNotice) this.resumeWake(run.key)
      // Commands the turn leaves running (its own and its subagents'): checked against Codex's list
      // now, then every minute.
      const chatKey = run.sessionId && `${run.profile.id}|${run.sessionId}`
      for (const watch of this.commands.values()) {
        if (!handle || watch.client !== handle.client || watch.chatKey !== chatKey) continue
        // Also when Codex never reported the turn's end (an abandoned turn).
        if (watch.threadId === handle.threadId && watch.turnRunning) this.threadTurn(watch, false)
        clearTimeout(watch.timer)
        watch.timer = undefined
        this.scheduleCommandCheck(watch, 0)
      }
      if (!run.sessionId && run.usedAttachments) {
        await this.attachments.remove(run.profile.id, this.attachmentKey(run)).catch(this.options.onBackgroundError ?? (() => {}))
      }
      run.lease?.release()
      run.finalized = true
      const stopped = stoppedLate()
      // A stopped subagent is stopped with what it started, also when the stop came this late.
      if (stopped && !run.interrupted && run.subagent && run.sessionId) void this.terminateChatCommands(run.profile.id, run.sessionId)
      if (run.step && next && !stopped) this.forward(run, next)
      else if (run.step && (next || hold) && stopped) {
        this.emit(run, { type: "finish", usage: this.stepUsage(run), finishReason: { unified: "stop", raw: "interrupted" } })
        this.closeStep(run)
      } else if (run.step && hold && run.sessionId) {
        this.heldSteps.set(run.key, run)
        // The commands may have ended meanwhile, with or without a note (a note continues it).
        this.settleHeld(run.profile.id, run.sessionId)
      } else if (run.step) this.closeStep(run)
      if (this.continuations.get(run.key) === run) {
        clearTimeout(run.continuationTimer)
        run.continuationTimer = setTimeout(() => this.clearContinuation(run), this.options.toolTimeoutMs ?? TOOL_TIMEOUT_MS)
        run.continuationTimer.unref?.()
      }
      run.done.resolve()
    }
  }

  private unsubscribeThread(handle: Handle) {
    return handle.client.request("thread/unsubscribe", { threadId: handle.threadId }, { timeoutMs: 5_000 }).catch(() => {})
  }

  /**
   * Asks Codex a side question about a chat (`thread/sample`: one answer from the thread's context,
   * never added to it): from its running turn as it is now, else from its latest finished turn.
   */
  private async sideAnswer(profile: ProfileInfo, key: string, sessionId: string | undefined, question: string): Promise<string> {
    if (!question) return SIDE_USAGE
    const blocked = this.blockedByQuota(profile.id)
    if (blocked) return blocked
    const sample = async (client: AppServerClient, threadId: string, turnId: string, live: boolean) => {
      const prompt = live ? sidePrompt(question) : sidePrompt(question, { commands: this.sideCommands(key), now: Date.now() })
      const result = await client.request<{ text?: string | null }>("thread/sample", {
        threadId, expectedTurnId: turnId, prompt, ...(live ? { allowInProgressTurn: true } : {}),
      }, { timeoutMs: SIDE_QUESTION_MS })
      return typeof result?.text === "string" && result.text.trim() ? result.text.trim() : SIDE_TOOL
    }
    const active = this.active.get(key)
    if (active?.handle && active.turnId && !active.finishing && !active.handle.client.closed) {
      try {
        return await sample(active.handle.client, active.handle.threadId, active.turnId, true)
      } catch (error) {
        // The turn ended meanwhile: the latest finished turn answers.
        if (!sampleStale(error)) throw error
      }
    }
    const stored = sessionId ? await this.threads.get(profile.id, sessionId) : undefined
    if (!stored?.threadId) return SIDE_NO_THREAD
    if (this.options.profileActive && !this.options.profileActive(profile)) throw new Error("The Codex profile is no longer active")
    const lease = await this.servers.acquire(profile)
    try {
      const { client } = lease
      let resumed = false
      const latest = async (): Promise<TurnInfo | undefined> => {
        const live = this.handles.get(key)
        if (live?.client === client && live.threadId === stored.threadId) {
          const page = await client.request<{ data?: TurnInfo[] }>("thread/turns/list", {
            threadId: stored.threadId, limit: 1, itemsView: "notLoaded",
          }, { timeoutMs: 10_000 })
          return page?.data?.[0]
        }
        // Not loaded in this app-server: Codex samples only a loaded thread.
        resumed = true
        const response = await client.request<{ thread?: { id?: string }; initialTurnsPage?: { data?: TurnInfo[] } | null }>("thread/resume", {
          threadId: stored.threadId, excludeTurns: true, initialTurnsPage: { limit: 1, itemsView: "notLoaded" }, approvalsReviewer: "user",
        })
        if (response?.thread?.id !== stored.threadId) throw new Error("Codex resumed a different thread ID")
        return response.initialTurnsPage?.data?.[0]
      }
      try {
        for (let attempt = 0; ; attempt++) {
          const turn = await latest()
          if (!turn?.id) return SIDE_NO_THREAD
          try {
            return await sample(client, stored.threadId, turn.id, turn.status === "inProgress")
          } catch (error) {
            if (attempt > 0 || !sampleStale(error)) throw error
          }
        }
      } finally {
        // A thread loaded only for this goes back (as a compaction's does), unless the chat uses it
        // by now: a turn (any later one resumes it after this), a compaction, or running commands.
        const live = this.handles.get(key)
        if (resumed && !client.closed && !this.active.has(key) && !this.compacting.has(key) &&
            !(live?.client === client && live.threadId === stored.threadId) && !this.commands.get(`${profile.id}\0${stored.threadId}`)?.items.size) {
          void client.request("thread/unsubscribe", { threadId: stored.threadId }, { timeoutMs: 5_000 }).catch(() => {})
        }
      }
    } finally {
      lease.release()
    }
  }

  /** The chat's side question for a message (one asked with "send now" is asked once). */
  private askSide(run: Run, question: string, id?: string): SideAnswer {
    const known = id ? this.sideAnswers.get(run.key)?.get(id) : undefined
    if (known) return known
    const entry: SideAnswer = {
      question,
      answer: this.sideAnswer(run.profile, run.key, run.sessionId, question)
        .catch((error: unknown) => `Couldn't ask Codex: ${redactSecrets(error instanceof Error ? error.message : String(error))}`),
      shown: false,
    }
    if (id) {
      let answers = this.sideAnswers.get(run.key)
      if (!answers) this.sideAnswers.set(run.key, answers = new Map())
      answers.set(id, entry)
      if (answers.size > MAX_SIDE_ANSWERS) answers.delete(answers.keys().next().value!)
    }
    return entry
  }

  /** Shows a side answer in a running turn's reply as soon as it is in, its question quoted. */
  private showSideInRun(run: Run, entry: SideAnswer): void {
    void entry.answer.then((text) => {
      if (entry.shown || run.finishing || run.interrupted) return
      // No reply to show it in right now: the turn's end or the message's own request shows it.
      if (!run.step && !run.detached && !run.deliveredTools.size) return
      entry.shown = true
      for (const part of run.translator?.finish() ?? []) this.emit(run, part)
      this.localText(run, sideAnswerText(entry.question, text))
    })
  }

  private async steerRun(run: Run, input: UserInput[], id?: string, caller?: Run, signal?: AbortSignal): Promise<boolean> {
    const sent = id ? run.steered.get(id) : undefined
    if (sent) return sent
    const send = async () => {
      const started = await run.started.promise
      const delivered = (messageId: string) => run.stored?.steeredMessageIds?.includes(messageId) ||
        run.stored?.sentMessageIds?.includes(messageId) || this.steeredMessages.get(run.key)?.has(messageId) ||
        this.sentMessages.get(run.key)?.has(messageId)
      // A caller with a partly delivered batch must still process its remaining messages.
      if (id && delivered(id)) return !caller?.batchIds || caller.batchIds.every(delivered)
      if (!started || run.finishing || run.interrupted || caller?.interrupted || signal?.aborted || !run.handle || !run.turnId) return false
      const { client, threadId } = run.handle
      try {
        await client.request("turn/steer", { threadId, expectedTurnId: run.turnId, input, ...(id ? { clientUserMessageId: id } : {}) })
      } catch (error) {
        if (steerFallback(error)) return false
        throw error
      }
      if (id) {
        run.lastCoveredUserId = id
        const ids = caller?.batchIds ?? [id]
        for (const sentId of ids) run.steeredIds.add(sentId)
        this.recordDelivery(run, ids, "steeredMessageIds")
        if (run.deliveryWrite) await run.deliveryWrite
      }
      return true
    }
    const pending = send()
    if (id) run.steered.set(id, pending)
    return pending
  }

  steerSession(sessionId: string, id: string, text: string, signal?: AbortSignal): Promise<boolean> {
    const active = [...this.active.values()].filter((candidate) => candidate.sessionId === sessionId && !candidate.finishing)
    const run = active.length === 1 ? active[0] : undefined
    const question = parseSideQuestion(text)
    if (question !== null) {
      // /btw with "send now": answered from the live turn, which goes on untouched; the answer shows
      // in its reply. OpenCode delivers the message later: it's then neither sent nor answered again.
      if (!run || run.userMessageId === id) return Promise.resolve(false)
      this.showSideInRun(run, this.askSide(run, question, id))
      return Promise.resolve(true)
    }
    if (!run || run.userMessageId === id || !text.trim()) return Promise.resolve(false)
    return this.steerRun(run, [textInput(text)], id, undefined, signal).then((steered) => {
      if (steered && run.steeredIds.has(id)) this.handOver(run, id)
      return steered
    })
  }

  private interrupt(run: Run) {
    // A subagent's held reply: Stop ends what it waits for, and the reply.
    if (this.heldSteps.get(run.key) === run) {
      if (run.sessionId) void this.terminateChatCommands(run.profile.id, run.sessionId)
      return this.endHeld(run, "interrupted")
    }
    if (run.finishing) run.stoppedLate = true
    if (run.interrupted || run.finishing) return
    run.interrupted = true
    run.stopped.abort()
    for (const [id, pending] of run.pendingTools) this.completeTool(run, id, pending.cancel("The Codex turn was interrupted."))
    for (const id of run.approvals.keys()) this.withdrawApproval(run, id, true)
    if (run.turnId) this.sendInterrupt(run)
    // A stopped subagent is stopped with the commands it started (its parent cancelled it).
    if (run.subagent && run.sessionId) void this.terminateChatCommands(run.profile.id, run.sessionId)
  }

  private sendInterrupt(run: Run) {
    if (!run.handle || !run.turnId || run.interruptTimer) return
    const handle = run.handle
    const { client, threadId } = handle
    run.interruptTimer = setTimeout(() => {
      if (run.finishing) return
      // Codex did not stop this turn in time. Give up on it locally only: other chats may share
      // this app-server, so it is stopped only when nobody else is using it.
      if (this.handles.get(run.key) === handle) {
        clearTimeout(handle.idle)
        this.handles.delete(run.key)
      }
      void this.finish(run, undefined, new Error("Codex did not stop the turn in time; it was abandoned."))
        .then(() => this.releaseIfHung(client))
        .then(async (running) => {
          if (await this.servers.stopIfUnused(run.profile.id, client)) this.noteStopped(running, "hung")
        })
        .catch(this.options.onBackgroundError ?? (() => {}))
    }, this.options.interruptTimeoutMs ?? INTERRUPT_TIMEOUT_MS)
    run.interruptTimer.unref?.()
    void client.request("turn/interrupt", { threadId, turnId: run.turnId }).catch(() => {})
  }

  interruptSession(sessionId: string) {
    this.abandonToolStep(sessionId)
    for (const run of this.active.values()) if (run.sessionId === sessionId) this.interrupt(run)
    for (const run of [...this.heldSteps.values()]) if (run.sessionId === sessionId) this.interrupt(run)
  }

  /**
   * A message sent into the running turn that only OpenCode can hand over (it has files): the step
   * ends at its next good moment, and OpenCode's next request brings it (see admit).
   */
  requestDelivery(sessionId: string, id: string) {
    const active = [...this.active.values()].filter((candidate) => candidate.sessionId === sessionId && !candidate.finishing)
    const run = active.length === 1 ? active[0] : undefined
    // This turn's own message, or one it has already (its event came late).
    if (!run || id === run.userMessageId || run.admitted.has(id) || run.steeredIds.has(id) || run.batchIds?.includes(id)) return
    this.handOver(run, id)
  }

  /**
   * The message left OpenCode's inbox (`gone`), or waits for a turn of its own: no step ends for it.
   * A queued one Codex took already still gets its boundary: its request continues this turn.
   */
  cancelDelivery(sessionId: string, id: string, gone: boolean) {
    for (const run of this.active.values()) if (run.sessionId === sessionId && (gone || !run.steeredIds.has(id))) run.steerPending.delete(id)
  }

  abandonToolStep(sessionId: string) {
    for (const run of this.continuations.values()) {
      if (run.sessionId !== sessionId || run.step) continue
      this.clearContinuation(run)
      run.deliveredTools.clear()
      this.interrupt(run)
    }
  }

  /**
   * Whether the chat's Codex thread has OpenCode tools. A thread created with the switch on but no
   * tool to offer (e.g. its first request came before the tools were there) has none, so the
   * popover asks for a Reset instead of looking fine.
   */
  async threadCodeMode(profileId: string, sessionId: string): Promise<boolean | undefined> {
    const stored = await this.threads.get(profileId, sessionId)
    return stored && !!stored.codeMode && Object.keys(stored.toolNames ?? {}).length > 0
  }

  /**
   * OpenCode is compacting a chat whose Codex turn waits for OpenCode tool results: the results in
   * the transcript being summarized are kept, since the next request's prompt may no longer have them
   * (and the session's context then starts at the checkpoint).
   */
  captureToolResults(sessionId: string, messages: readonly unknown[]): void {
    // By session, whichever profile's turn waits: the compaction may run with another model.
    // A tool can end before its step does, while the turn isn't a continuation yet.
    for (const run of new Set([...this.active.values(), ...this.continuations.values()])) {
      if (run.sessionId !== sessionId || !run.deliveredTools.size) continue
      const found = new Map([...storedToolResults(messages, run.deliveredTools), ...transcriptToolResults(messages, run.deliveredTools)])
      if (found.size) run.capturedResults = new Map([...run.capturedResults ?? [], ...found])
    }
  }

  /** Compaction hook: the user messages a summary the plugin made folds in (see checkpointTail). */
  rememberCheckpointTail(sessionId: string, summary: string, tail: readonly any[]): void {
    const key = `${sessionId}\u0000${createHash("sha256").update(summary.trim()).digest("hex")}`
    this.checkpointTails.delete(key)
    if (tail.length) this.checkpointTails.set(key, tail.map((message) => ({ ...message })))
    while (this.checkpointTails.size > 50) this.checkpointTails.delete(this.checkpointTails.keys().next().value as string)
  }

  /**
   * Context hook: a checkpoint's stored metadata says this plugin made it for a Codex thread. The
   * request rebuilds the checkpoint without that metadata; prepare reads it from here.
   */
  noteCheckpointCoverage(sessionId: string, summary: string, covers: unknown): void {
    const value = covers && typeof covers === "object" ? covers as Record<string, unknown> : undefined
    if (typeof value?.profileId !== "string" || typeof value?.threadId !== "string") return
    const key = `${sessionId}\u0000${createHash("sha256").update(summary.trim()).digest("hex")}`
    this.checkpointCoverage.delete(key)
    this.checkpointCoverage.set(key, { profileId: value.profileId, threadId: value.threadId })
    while (this.checkpointCoverage.size > 200) this.checkpointCoverage.delete(this.checkpointCoverage.keys().next().value as string)
  }

  /** Checkpoints in a request's history get the thread they cover, when the context hook saw it. */
  private withCoverage(sessionId: string | undefined, history: HistoryMessage[]): HistoryMessage[] {
    if (!sessionId) return history
    return history.map((message) => {
      if (message.role !== "checkpoint" || message.threadId) return message
      const covers = this.checkpointCoverage.get(`${sessionId}\u0000${createHash("sha256").update(message.text.trim()).digest("hex")}`)
      return covers ? { ...message, ...covers } : message
    })
  }

  /** A chat's latest prompts as OpenCode received them (the `prompt` hook), by chat. */
  private readonly recordedPrompts = new Map<string, RecordedPrompt[]>()

  /** Remembers a prompt sent in a chat (the latest few): a compaction may keep it only as text. */
  rememberPrompt(sessionId: string, prompt: RecordedPrompt): void {
    const list = (this.recordedPrompts.get(sessionId) ?? []).filter((x) => x.id !== prompt.id)
    list.push(prompt)
    this.recordedPrompts.set(sessionId, list.slice(-20))
    while (this.recordedPrompts.size > 50) this.recordedPrompts.delete(this.recordedPrompts.keys().next().value as string)
  }

  /** What is still to be answered after a compaction that kept a stretch (see keptTailFromPrompts). */
  async keptTailFor(profileId: string, sessionId: string, recent: string | undefined): Promise<any[] | undefined> {
    const stored = await this.threads.get(profileId, sessionId).catch(() => undefined)
    return keptTailFromPrompts(recent, this.recordedPrompts.get(sessionId) ?? [], stored?.lastCoveredUserMessageId ?? stored?.lastUserMessageId)
  }

  /** The unanswered messages of a checkpoint's kept stretch, from its text (see foldedTail). */
  foldedTailFor(sessionId: string, recent: string | undefined): any[] {
    return foldedTail(recent, this.recordedPrompts.get(sessionId) ?? [])
  }

  /** The user messages a summary the plugin made folded in, if this plugin instance made it. */
  checkpointTailFor(sessionId: string, summary: string): readonly any[] | undefined {
    return this.checkpointTails.get(`${sessionId}\u0000${createHash("sha256").update(summary.trim()).digest("hex")}`)
  }

  async compactionCoverage(profileId: string, sessionId: string) {
    const stored = await this.threads.get(profileId, sessionId)
    if (!stored?.lastTurnId) return
    const raw = await this.options.history?.(sessionId)
    const history = raw && sessionHistory(raw)
    return history && compactionCoverage(history, profileId, stored)
  }

  async settleProfile(profileId: string): Promise<void> {
    for (const run of this.continuations.values()) {
      if (run.profile.id !== profileId) continue
      this.clearContinuation(run)
      run.deliveredTools.clear()
      this.interrupt(run)
    }
    const runs = [...this.active.values()].filter((run) => run.profile.id === profileId)
    for (const run of runs) this.interrupt(run)
    await Promise.all(runs.map((run) => run.done.promise))
  }

  async forget(profileId: string, sessionId: string) {
    const key = this.key(profileId, sessionId)
    this.chatLineage.delete(key)
    // The old thread's commands run on, but their ends no longer concern the chat.
    this.takeWake(key)
    const mute = () => {
      for (const watch of this.commands.values()) {
        if (watch.chatKey !== `${profileId}|${sessionId}`) continue
        watch.wake = false
        // Nor can the user still allow what the old thread's subagents asked for.
        this.withdrawAgentApprovals(watch, true)
      }
    }
    mute()
    const run = this.active.get(key)
    if (run) {
      this.interrupt(run)
      await run.done.promise
      mute()
      // A note the turn held but never sent was put back as it ended.
      this.takeWake(key)
    }
    const handle = this.handles.get(key)
    if (handle) {
      clearTimeout(handle.idle)
      this.handles.delete(key)
      await this.unsubscribeThread(handle)
    }
    this.steeredMessages.delete(key)
    this.sideAnswers.delete(key)
    this.sentMessages.delete(key)
    const continuation = this.continuations.get(key)
    if (continuation) this.clearContinuation(continuation)
    if (!await this.threads.get(profileId, sessionId)) return
    await this.threads.claim(profileId, sessionId, () => this.threads.set(profileId, sessionId, undefined))
  }

  /**
   * Asks Codex to compact the chat's thread (`thread/compact/start`). A live thread is compacted in
   * place; otherwise it is resumed for the duration of the compaction and unsubscribed afterwards.
   */
  async compact(profile: ProfileInfo, sessionId: string, timeoutMs = COMPACTION_TIMEOUT_MS): Promise<void> {
    const key = this.key(profile.id, sessionId)
    const blocked = this.blockedByQuota(profile.id)
    if (blocked) throw new Error(blocked)
    // Same rule as the turn side: a chat runs one thing at a time. Compaction refuses to start
    // over a reply; a turn that arrives during compaction waits for it (see execute).
    if (this.compacting.has(key)) throw new Error("This chat is already being compacted")
    if (this.active.has(key) || this.continuations.has(key)) throw new Error("Wait for the current reply to finish first")
    // The chat stays held until the compaction settles, which runCompaction bounds.
    const pending = this.runCompaction(profile, sessionId, key, timeoutMs)
    this.compacting.set(key, pending)
    void pending.catch(() => {}).then(() => {
      if (this.compacting.get(key) !== pending) return
      this.compacting.delete(key)
      this.resumeWake(key)
    })
    await pending
  }

  /**
   * Runs a compaction to its end, with a deadline: past it the compaction's turn is interrupted.
   * Without Codex confirming the stop in time, the thread's state is unknown, so the chat takes no
   * turn on it while that app-server runs (see execute), until Codex reports the compaction over.
   */
  private async runCompaction(profile: ProfileInfo, sessionId: string, key: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const stored = await this.threads.get(profile.id, sessionId)
    if (!stored?.threadId) throw new Error("This chat has no Codex thread yet")
    const { threadId } = stored
    if (this.compactionHeld(profile.id, threadId)) throw new Error(COMPACTION_HELD)
    const lease = await this.servers.acquire(profile)
    const { client } = lease
    let unsubscribe = () => {}
    let turnId: string | undefined
    let compacted = false
    let cold = false
    let held = false
    // Once stopping, the compaction's turn is interrupted as soon as its ID is known.
    let stopping = false
    const interruptTurn = () => {
      if (turnId) void client.request("turn/interrupt", { threadId, turnId }, { timeoutMs: 5_000 }).catch(() => {})
    }
    const unsubscribeThread = async () => {
      if (cold && !client.closed) await client.request("thread/unsubscribe", { threadId }, { timeoutMs: 5_000 }).catch(() => {})
    }
    try {
      const done = new Promise<void>((resolve, reject) => {
        unsubscribe = this.servers.subscribe({
          notification: (_profile, from, method, params) => {
            if (from !== client || params?.threadId !== threadId) return
            if (method === "turn/started" && typeof params.turn?.id === "string" && !turnId) {
              turnId = params.turn.id
              if (stopping) interruptTurn()
            }
            // Only this compaction's own end counts, not a late one from another turn of the thread.
            const ours = turnId ? (method === "turn/completed" ? params.turn?.id : params.turnId) === turnId : method === "thread/compacted"
            if (!ours) return
            if (method === "thread/compacted") compacted = true
            if (method === "thread/compacted" || method === "turn/completed") resolve()
          },
          exit: (_profile, from) => {
            if (from === client) reject(new Error("Codex app-server exited during the compaction"))
          },
        })
      })
      done.catch(() => {})
      if (client.closed) throw new Error("Codex app-server exited during the compaction")
      const live = this.handles.get(key)
      if (live?.client !== client || live.threadId !== threadId) {
        const resumed = await client.request("thread/resume", { threadId, excludeTurns: true, approvalsReviewer: "user" })
        cold = true
        if (resumed?.thread?.id !== threadId) throw new Error("Codex resumed a different thread ID")
      }
      if (signal?.aborted) throw new Error(COMPACTION_NOT_SENT)
      try {
        // The deadline covers the request too. A refusal is final; without an answer, Codex may
        // have started compacting, so it is watched (and stopped) like a compaction that runs.
        const submitted = client.request("thread/compact/start", { threadId }).catch((error: unknown) => {
          if (error instanceof AppServerError && error.code !== undefined) throw error
        })
        // Stopping (the chat's Stop or Reset) ends the wait like the deadline does.
        if (await settles(submitted.then(() => done), timeoutMs, signal)) return
        stopping = true
        interruptTurn()
        if (await settles(done, this.options.compactionStopMs ?? COMPACTION_STOP_MS)) {
          if (compacted) return
          throw new Error(signal?.aborted ? "The compaction was stopped." : "Codex took too long to compact this chat, so the compaction was stopped.")
        }
        held = true
        const thread = `${profile.id}\0${threadId}`
        this.heldCompactions.set(thread, client)
        void done.catch(() => {}).then(() => {
          if (this.heldCompactions.get(thread) === client) this.heldCompactions.delete(thread)
          unsubscribe()
          return unsubscribeThread()
        })
        throw new Error(COMPACTION_HELD)
      } finally {
        if (!held) await unsubscribeThread()
      }
    } finally {
      if (!held) unsubscribe()
      lease.release()
    }
  }

  /** A timed-out compaction of the thread may still run (see runCompaction): no turn goes to it. */
  private compactionHeld(profileId: string, threadId?: string) {
    const client = threadId ? this.heldCompactions.get(`${profileId}\0${threadId}`) : undefined
    return !!client && !client.closed
  }

  /**
   * OpenCode compacted the chat into a checkpoint this plugin made for the thread: Codex compacts
   * the thread too, once, before the next turn (a run waiting for tool results never gets here).
   */
  private async compactForCheckpoint(run: Run, checkpoint: string) {
    // Rechecked after the session read: a chat stopped meanwhile doesn't start one.
    if (!run.sessionId || !run.stored || run.interrupted || this.disposed) return
    this.localText(run, "Compacting context…", "reasoning")
    try {
      await this.runCompaction(run.profile, run.sessionId, run.key, COMPACTION_TIMEOUT_MS, run.stopped.signal)
      this.localText(run, "Context compacted", "reasoning")
    } catch (error) {
      if (error instanceof Error && error.message === COMPACTION_HELD) throw error
      // Nothing reached Codex: the next turn still compacts for this checkpoint.
      if (error instanceof Error && error.message === COMPACTION_NOT_SENT) return
      this.options.onBackgroundError?.(error)
    }
    run.stored = { ...run.stored, compactionAttemptedFor: checkpoint }
    await this.threads.set(run.profile.id, run.sessionId, run.stored)
  }

  /** Subagents and commands running now in a chat (live status for the GUI). */
  getActivity(profileId: string, sessionId: string): Activity[] {
    const key = `${profileId}|${sessionId}`
    const turn = (this.activity.get(key) ?? []).map((a) => ({ ...a }))
    // A subagent an earlier turn left working can be used by this one too: listed once.
    const listed = new Set(turn.map((agent) => agent.id))
    return [...turn, ...this.commandActivity(key).filter((item) => !listed.has(item.id))]
  }

  private hasActivity(key: string): boolean {
    return this.activity.has(key) || [...this.commands.values()].some((watch) => watch.chatKey === key && watch.items.size > 0)
  }

  /**
   * Records a chat's running subagents as reported by `owner` (one turn's translator); an older
   * turn's late reports are ignored. GUI updates go out at most about once a second, except that
   * "nothing running" goes out at once.
   */
  private setActivity(key: string, owner: object | null, items: SubagentActivity[]): void {
    if (owner && this.activityOwners.get(key) !== owner) return
    if (this.disposed && items.length) return
    if (items.length === 0 && !this.activity.has(key) && !this.activityEmits.get(key)?.timer) return
    if (items.length === 0) this.activity.delete(key)
    else this.activity.set(key, items)
    this.pushActivity(key)
  }

  /** Sends a chat's live status: at most about once a second, but "nothing running" at once. */
  private pushActivity(key: string): void {
    const emit = () => {
      const state = this.activityEmits.get(key)
      if (state?.timer) clearTimeout(state.timer)
      if (this.hasActivity(key)) this.activityEmits.set(key, { at: Date.now() })
      else this.activityEmits.delete(key)
      const i = key.indexOf("|")
      try {
        this.options.onActivity?.(key.slice(0, i), key.slice(i + 1), this.getActivity(key.slice(0, i), key.slice(i + 1)))
      } catch {}
    }
    const state = this.activityEmits.get(key)
    if (!this.hasActivity(key) || !state) return emit()
    if (state.timer) return
    const wait = 1_000 - (Date.now() - state.at)
    if (wait <= 0) return emit()
    state.timer = setTimeout(emit, wait)
    state.timer.unref?.()
  }

  private clearActivity(key: string): void {
    this.activityOwners.delete(key)
    this.setActivity(key, null, [])
  }

  async deleteSession(profileId: string, sessionId: string) {
    const chatKey = `${profileId}|${sessionId}`
    const held = this.heldSteps.get(this.key(profileId, sessionId))
    if (held) this.endHeld(held, "deleted")
    this.subagentChats.delete(this.key(profileId, sessionId))
    this.clearActivity(chatKey)
    // The turn first (it can start no command after), then its commands: nothing could reach them
    // any more, so Codex ends them.
    await this.forget(profileId, sessionId)
    this.stoppedNotices.delete(this.key(profileId, sessionId))
    for (const watch of [...this.commands.values()]) {
      if (watch.chatKey !== chatKey) continue
      await this.stopAgent(watch)
      if ([...watch.items.values()].some((item) => !item.processId && !item.subagent)) await this.checkCommands(watch)
      const ids = [...watch.items.values()].map((item) => item.processId).filter((id): id is string => !!id)
      await Promise.all(ids.map((processId) => watch.client.request("thread/backgroundTerminals/terminate", { threadId: watch.threadId, processId }, { timeoutMs: 5_000 }).catch(() => {})))
      this.dropWatch(watch)
    }
    await this.attachments.remove(profileId, sessionId)
  }

  async dispose() {
    for (const run of [...this.heldSteps.values()]) this.endHeld(run, "plugin_unloaded")
    this.disposed = true
    for (const wake of this.wakes.values()) clearTimeout(wake.timer)
    this.wakes.clear()
    for (const handle of this.handles.values()) clearTimeout(handle.idle)
    this.handles.clear()
    for (const run of this.continuations.values()) this.clearContinuation(run)
    for (const run of this.active.values()) this.interrupt(run)
    for (const key of new Set([...this.activity.keys(), ...this.activityEmits.keys(), ...this.activityOwners.keys()])) this.clearActivity(key)
    this.held.clear()
    clearTimeout(this.heldSweep)
    for (const [client, requests] of this.heldRequests) {
      for (const request of requests) {
        clearTimeout(request.timer)
        this.rejectRequest(client, request.id, request.method, request.params)
      }
    }
    this.heldRequests.clear()
    // Stopping the app-servers ends the commands they run: each chat's next reply says so, also
    // after a reload (kept with the chat's thread; a notice not shown yet goes along).
    const running = this.runningByChat([...this.commands.values()])
    for (const watch of [...this.commands.values()]) this.dropWatch(watch)
    await this.servers.dispose()
    await Promise.all([...this.active.values()].map((run) => run.done.promise))
    this.noteStopped(running, "reload")
    await Promise.all([...this.stoppedNotices].map(async ([key, notice]) => {
      const i = key.indexOf(":")
      const [profileId, sessionId] = [key.slice(0, i), key.slice(i + 1)]
      const stored = await this.threads.get(profileId, sessionId)
      if (stored) await this.threads.set(profileId, sessionId, { ...stored, stoppedNotice: stored.stoppedNotice ? `${stored.stoppedNotice}\n\n${notice}` : notice })
    }).map((write) => settleWithin(write.catch(() => {}), 3_000)))
    this.stoppedNotices.clear()
    this.unsubscribe()
  }
}

/** A promise's value, or undefined when it fails, takes longer than a time, or the signal aborts. */
function within<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop = () => {}
  const give = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
    timer.unref?.()
    stop = () => resolve(undefined)
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
  })
  return Promise.race([promise.catch(() => undefined), give]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)
  })
}

/** A promise's value, or undefined past a time or once the signal aborts. */
function settleWithin<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop = () => {}
  const give = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
    timer.unref?.()
    stop = () => resolve(undefined)
    if (signal?.aborted) stop()
    else signal?.addEventListener("abort", stop, { once: true })
  })
  return Promise.race([promise, give]).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener("abort", stop)
  })
}

/** Whether a promise settles within a time, unless aborted (true), or not (false): its failure still rejects. */
function settles(promise: Promise<void>, ms: number, signal?: AbortSignal): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stop = () => {}
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
    stop = () => resolve(false)
    if (signal?.aborted) stop()
    else signal?.addEventListener("abort", stop, { once: true })
  })
  return Promise.race([promise.then(() => true), timeout]).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener("abort", stop)
  })
}

export function chatTitle(text: string): string {
  // An image- or file-only first message has an empty <message>.
  return titleFromRequest(text) || (/<message>\s*<\/message>/.test(text) ? "Attachment" : "Codex chat")
}

/**
 * A title from OpenCode's title request, without a model. The request wraps the chat's first message
 * (`<message>`) or, to regenerate, the conversation (`<conversation>`, "Original request:" then
 * "Recent conversation:" with `User:` / `Assistant:` turns) and the current title, which the answer
 * must differ from. Empty when the request has no usable text (an attachment-only first message).
 */
export function titleFromRequest(text: string): string {
  const line = (value: string) => value.trim().split(/\r?\n/).find((part) => part.trim())?.trim().slice(0, 80) ?? ""
  const current = /\nCurrent title: ([^\n]*)\nReply with only a different title\.\s*$/.exec(text)?.[1]?.trim()
  // The wrapper is whichever tag opens first, up to its last closing tag: the user's own text may
  // hold the same tags.
  const opens = (tag: string) => { const at = text.indexOf(`<${tag}>\n`); return at < 0 ? Infinity : at }
  const outer = opens("conversation") < opens("message") ? "conversation" : "message"
  const start = opens(outer) + outer.length + 3
  const end = text.lastIndexOf(`\n</${outer}>`)
  const inside = Number.isFinite(start) && end >= start ? text.slice(start, end) : undefined
  const message = outer === "message" ? inside : undefined
  const conversation = outer === "conversation" ? inside : undefined
  const candidates: string[] = []
  if (conversation !== undefined) {
    const [original, recent = ""] = conversation.replace(/^Original request:\n/, "").split("\n\nRecent conversation:\n")
    // The latest request first: a regenerated title should say where the chat is now.
    const users = recent.split(/\n\n(?=User: |Assistant: )/).filter((turn) => turn.startsWith("User: "))
    for (const turn of users.reverse()) candidates.push(line(turn.slice("User: ".length)))
    candidates.push(line(original), ...original.split(/\r?\n/).slice(1).map(line))
  } else if (message !== undefined) {
    candidates.push(line(message), ...message.split(/\r?\n/).slice(1).map(line))
  } else {
    candidates.push(line(text))
  }
  const usable = candidates.filter(Boolean)
  return usable.find((title) => title !== current) ?? usable[0] ?? ""
}

/**
 * Codex's own compaction threshold for a thread: just above OpenCode's default auto-compaction
 * trigger, so OpenCode compacts first when the chat is idle and Codex covers growth within a turn.
 * OpenCode's trigger (2.4.5 calculateCeiling, no buffer set) is the window less 15% of it, or less
 * 16k when that is more and the window is at least 32k. Plugins can't read OpenCode's compaction
 * settings, so its defaults are assumed.
 */
export function autoCompactLimit(window?: number): number | undefined {
  if (!window || !Number.isSafeInteger(window) || window <= 0) return
  const trigger = window - Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0)
  if (trigger <= 0) return
  return Math.min(trigger + Math.ceil(window * 0.02), window - 1)
}
