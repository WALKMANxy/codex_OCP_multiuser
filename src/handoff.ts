import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { record } from "./approvals.js"
import type { StoredThread } from "./thread-store.js"

export const COMPACTION_MARKER = "codexMultiuserCompaction"
const LIMIT = 16_000
const HEADER = "Earlier conversation from this OpenCode chat (historical context only; the current request follows):"
const TRUNCATED = "\n[Earlier conversation truncated]"

/**
 * OpenCode 2.6 passes only a user message's text and files on to the model (no metadata), so the
 * context hook carries each message's ID in a last text part of its own, and the request takes it
 * back out (restoreMessageIds) before anything reads the prompt.
 */
const MESSAGE_ID_MARKER = /^\u2063codex-multiuser-message-id:([A-Za-z0-9_-]{1,128})\u2063$/

/** A user message from the context hook, with its OpenCode ID carried in a marker text part. */
export function withMessageIdMarker<T extends { id?: unknown; content?: unknown }>(message: T): T {
  if (typeof message.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(message.id)) return message
  const marker = { type: "text", text: `\u2063codex-multiuser-message-id:${message.id}\u2063` }
  const content = typeof message.content === "string"
    ? [{ type: "text", text: message.content }, marker]
    : Array.isArray(message.content) ? [...message.content, marker] : undefined
  return content ? { ...message, content } : message
}

/** The prompt with each message's marker part (the last one: earlier ones are text the user pasted) removed and its ID tagged on the message (as before OpenCode 2.6). */
export function restoreMessageIds(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  if (!prompt.some((m) => m.role === "user" && m.content.some((part) => part.type === "text" && MESSAGE_ID_MARKER.test(part.text)))) return prompt
  return prompt.map((m) => {
    if (m.role !== "user") return m
    const at = m.content.findLastIndex((part) => part.type === "text" && MESSAGE_ID_MARKER.test(part.text))
    if (at < 0) return m
    const id = MESSAGE_ID_MARKER.exec((m.content[at] as { text: string }).text)![1]
    const content = m.content.filter((_, i) => i !== at)
    return { ...m, content, providerOptions: { ...m.providerOptions, codexMultiuser: { ...(m.providerOptions as any)?.codexMultiuser, messageId: id } } }
  })
}

export interface HistoryMessage {
  role: "assistant" | "user" | "checkpoint"
  text: string
  id?: string
  profileId?: string
  threadId?: string
  /** A checkpoint: the newest messages, which OpenCode kept word for word beside the summary. */
  recent?: string
  /** A checkpoint: its summary in the request, when another plugin put more in front of it. */
  shown?: string
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function marker(holder: unknown) {
  const value = record(holder)
  for (const metadata of [value?.providerOptions, value?.providerMetadata, value?.metadata]) {
    for (const [profileId, attrs] of Object.entries(record(metadata) ?? {})) {
      const meta = record(attrs)
      if (meta?.codexLocal === true) return { profileId, local: true }
      if (meta?.codexMultiuser === true) return { profileId, local: false }
    }
  }
}

function partText(parts: unknown, assistant = false): string {
  if (!Array.isArray(parts)) return ""
  return parts.flatMap((part) => {
    const value = record(part)
    if (value?.type !== "text" || (assistant && isLocalPart(value))) return []
    return string(value.text) ?? []
  }).join("\n").trim()
}

/** An answer of only tool calls: no text to hand over, but the model that made it worked here. */
function hasToolCall(parts: unknown): boolean {
  return Array.isArray(parts) && parts.some((part) => ["tool", "tool-call"].includes(String(record(part)?.type)))
}

function isLocalPart(part: unknown) {
  const meta = marker(part)
  if (meta) return meta.local
  // Older thread-lock notices can reach history without provider metadata.
  return record(part)?.text === "This chat is open in another Codex process. Close it there, or reset the chat to start a new thread."
}

/** A notice can share a reply with real output, including a tool call. */
export function isLocalAssistant(message: unknown): boolean {
  const value = record(message)
  const parts = value?.content
  return marker(value)?.local === true || (Array.isArray(parts) && parts.length > 0 && parts.every(isLocalPart))
}

/**
 * Where the recent context OpenCode appends to a checkpoint starts, or -1. Only its own trailing
 * block counts: right after the summary (the messages in it may hold the tag too).
 */
function recentStart(text: string): number {
  if (!/<\/recent-context>\s*<\/conversation-checkpoint>\s*$/.test(text)) return -1
  const joint = /<\/summary>\s*<recent-context>/.exec(text)
  return joint ? joint.index + joint[0].length - "<recent-context>".length : text.lastIndexOf("<recent-context>")
}

export function checkpointSummary(text: string): string | undefined {
  if (!text.startsWith("<conversation-checkpoint>") || !text.endsWith("</conversation-checkpoint>") ||
      !text.includes("The following is a summary and serialized record of earlier conversation.")) return
  // The summary is the conversation's own text and may hold the tags; OpenCode appends the recent
  // context (the user's text) after it: the summary ends at the last </summary> before that.
  const start = text.indexOf("<summary>")
  const trailing = recentStart(text)
  let end = trailing >= 0 ? text.lastIndexOf("</summary>", trailing) : -1
  if (end <= start) end = text.lastIndexOf("</summary>")
  if (start < 0 || end < start) return
  return text.slice(start + "<summary>".length, end).trim() || undefined
}

/**
 * The user messages after the last reply in what OpenCode compacts: the new message that
 * triggered the compaction, and any others since. OpenCode folds them into the checkpoint's recent
 * context as text, so the request after the compaction has only the checkpoint (checked against a
 * real OpenCode compaction): the plugin puts them back after it (see checkpointWithTail).
 */
/** A message's text parts, joined (a checkpoint's text, for checkpointSummary). */
export function messageText(message: any): string {
  return partText(message?.content)
}

export function checkpointTail(messages: readonly any[]): any[] {
  const last = messages.findLastIndex((message) => (message?.role === "assistant" && !isLocalAssistant(message)) || message?.role === "tool" ||
    (message?.role === "user" && !!checkpointSummary(partText(message.content))))
  return messages.slice(last + 1).filter((message) => message?.role === "user")
}

/**
 * The tail of a checkpoint whose messages the plugin didn't keep (a restart since the compaction):
 * from OpenCode's stored messages, the user messages after the last reply from the kept message
 * (`keepID`) on. Text only: their attachments can't be rebuilt from the store.
 */
export function storedCheckpointTail(stored: readonly unknown[], keepId: string): any[] {
  const start = stored.findIndex((entry) => record(entry)?.id === keepId)
  if (start < 0) return []
  const kept = stored.slice(start).map(record).filter((entry) => entry?.type === "user" || entry?.type === "assistant")
  const last = kept.findLastIndex((entry) => entry?.type === "assistant" && !isLocalAssistant(entry))
  return kept.slice(last + 1).flatMap((entry) => {
    const id = string(entry?.id)
    const text = string(entry?.text)
    return id && text ? [{ id, role: "user", content: [{ type: "text", text }] }] : []
  })
}

/** A user prompt as OpenCode received it (the `prompt` hook): what a kept stretch can't carry. */
export interface RecordedPrompt {
  readonly id: string
  readonly text: string
  readonly attachments: boolean
}

/**
 * The checkpoint's kept stretch, as OpenCode folds it in: `[User]: ...` / `[Assistant]: ...` entries,
 * whole. Subagent results, other sessions' messages and the plugin's wake-ups are `[Synthetic
 * context]`: input like the user's. Tool calls and results count as the model's output; what the user
 * ran in the shell, and a changed folder, are neither.
 */
export function recentEntries(recent: string): { role: "user" | "assistant"; text: string }[] {
  const parts = recent.split(/^\[(User|Assistant|Assistant tool call|Tool result|Tool error|Synthetic context|Shell)\]: ?/m).slice(1)
  const entries: { role: "user" | "assistant"; text: string }[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const text = parts[i + 1].trim()
    if (parts[i] === "Shell" || (parts[i] === "User" && /^The working directory has been changed to [^\n]*\.$/.test(text))) continue
    entries.push({ role: parts[i] === "User" || parts[i] === "Synthetic context" ? "user" : "assistant", text })
  }
  return entries
}

/** The kept stretch of a checkpoint: its metadata's `recent`, else the `<recent-context>` in its text. */
export function checkpointRecent(checkpoint: any, text: string): string | undefined {
  if (typeof checkpoint?.metadata?.recent === "string") return checkpoint.metadata.recent
  return trailingRecent(text)
}

const sameStart = (a: string, b: string) => {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 120)
  const x = norm(a)
  const y = norm(b)
  return x.length > 0 && (x.startsWith(y) || y.startsWith(x))
}

/**
 * After a compaction that kept a stretch of recent messages verbatim (from OpenCode's `keepID`),
 * the summary request ended before them: the messages recorded with the summary are stale, and the
 * new message reaches the plugin only as text (`recent`). The messages still to be answered: the
 * prompts after the last one a completed Codex turn covered, provided they are exactly the
 * stretch's last user entries, after its last reply. Undefined otherwise (that message unknown, a
 * restart, another model's turn in the stretch, attachments).
 */
export function keptTailFromPrompts(recent: string | undefined, prompts: readonly RecordedPrompt[], coveredId: string | undefined): any[] | undefined {
  if (!recent || !coveredId) return undefined
  const covered = prompts.findIndex((prompt) => prompt.id === coveredId)
  if (covered < 0) return undefined
  const entries = recentEntries(recent)
  const trailing = entries.slice(entries.findLastIndex((entry) => entry.role === "assistant") + 1)
  const unseen = prompts.slice(covered + 1)
  if (!trailing.length || unseen.length !== trailing.length) return undefined
  if (unseen.some((prompt, i) => prompt.attachments || !sameStart(prompt.text, trailing[i].text))) return undefined
  return unseen.map((prompt) => ({ id: prompt.id, role: "user", content: [{ type: "text", text: prompt.text }] }))
}

/** What precedes this message in a recent context that ends with it word for word; undefined when it doesn't. */
function beforeEntry(recent: string, text: string): string | undefined {
  const body = text.replace(/\r\n?/g, "\n").trim()
  if (!body) return
  for (const label of ["[User]: ", "[Synthetic context]: "]) {
    if (!recent.endsWith(label + body)) continue
    const before = recent.slice(0, recent.length - label.length - body.length)
    if (!before || before.endsWith("\n")) return before.trimEnd()
  }
}

/**
 * The messages a checkpoint kept only as text and nobody answered, from that text: when they can't be
 * matched to the recorded prompts (a restart, attachments), Codex must still get them, or the turn
 * would end without a word. Those recorded keep their IDs, so one Codex already has isn't sent again.
 */
export function foldedTail(recent: string | undefined, prompts: readonly RecordedPrompt[]): any[] {
  const used = new Set<string>()
  // First those the stretch ends with word for word: what they quote can look like other entries.
  let rest = (recent ?? "").replace(/\r\n?/g, "\n").trimEnd()
  const whole: any[] = []
  for (const prompt of prompts.toReversed()) {
    const text = prompt.text.replace(/\r\n?/g, "\n").trim()
    const before = used.has(prompt.id) ? undefined : beforeEntry(rest, text)
    if (before === undefined) continue
    used.add(prompt.id)
    whole.unshift({ id: prompt.id, role: "user", content: [{ type: "text", text }] })
    rest = before
  }
  const entries = recentEntries(rest)
  // From the newest back: of the same text sent twice, the later one is the later message.
  const folded = entries.slice(entries.findLastIndex((entry) => entry.role === "assistant") + 1).filter(({ text }) => text).reverse().map(({ text }) => {
    const known = prompts.findLast((prompt) => !used.has(prompt.id) && prompt.text.replace(/\r\n?/g, "\n").trim() === text)
    if (known) used.add(known.id)
    return { ...(known ? { id: known.id } : {}), role: "user", content: [{ type: "text", text }] }
  }).reverse()
  return [...folded, ...whole]
}

/**
 * The request's messages with the tail put back after its checkpoint, when the checkpoint is
 * the last message and its summary is one the plugin made (`tailFor` knows it); else unchanged.
 */
export function checkpointWithTail(messages: readonly any[], tailFor: (summary: string) => readonly any[] | undefined): any[] {
  const last = messages.findLastIndex((message) => message?.role === "user" || message?.role === "assistant")
  const checkpoint = messages[last]
  const summary = checkpoint?.role === "user" ? checkpointSummary(partText(checkpoint.content)) : undefined
  const tail = summary ? tailFor(summary) : undefined
  return tail?.length ? [...messages.slice(0, last + 1), ...tail.map((message) => ({ ...message })), ...messages.slice(last + 1)] : [...messages]
}

/**
 * The question of a `/btw <question>` message (empty for a bare `/btw`), else null. Like Codex's
 * and Claude Code's own /btw, it is answered beside the conversation and never becomes part of it.
 */
export function parseSideQuestion(text: string): string | null {
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim())
  return match ? (match[1] ?? "").trim() : null
}

/**
 * The message the plugin queues to wake an idle chat when background commands Codex started have
 * ended. Recognized by its exact text: never sent to Codex or to another model as the user's words.
 */
export const WAKE_TEXT = "Background work Codex started has finished. Its follow-up is below."

export function isWakeText(text: string): boolean {
  return text.trim() === WAKE_TEXT
}

/** A user message's text as history: a side question or a wake stays a boundary, without its text. */
function userText(text: string): string {
  return parseSideQuestion(text) === null && !isWakeText(text) ? text : ""
}

/** The recent context OpenCode appends to a checkpoint (its own trailing block only). */
function trailingRecent(text: string): string | undefined {
  const start = recentStart(text)
  if (start < 0) return
  return text.slice(start + "<recent-context>".length, text.lastIndexOf("</recent-context>")).trim() || undefined
}

function withRecent(recent: string | undefined): { recent?: string } {
  return recent ? { recent } : {}
}

/**
 * The stored history with its newest checkpoint as the request has it: with the recent messages
 * OpenCode kept beside the summary, and with what another plugin added to the summary (Claude Code's
 * own). Its stored text stays what it is known by.
 */
export function withAppliedCheckpoint(stored: readonly HistoryMessage[], request: readonly HistoryMessage[]): HistoryMessage[] {
  const applied = request.findLast((message) => message.role === "checkpoint")
  const text = applied?.text.trim()
  const index = text ? stored.findLastIndex((message) => message.role === "checkpoint" && !!message.text.trim() && text.endsWith(message.text.trim())) : -1
  return stored.map((message, i) => i !== index ? message : {
    ...message,
    ...withRecent(message.recent ?? applied!.recent),
    ...(text !== message.text.trim() ? { shown: text } : {}),
  })
}

/**
 * The handoff of a chat's stored history up to the current message. OpenCode stores a compaction after
 * the message that set it off, so `stored` may end before the checkpoint the request starts from: with
 * something to hand over, that checkpoint (from the `whole` history) then stands for what came before it.
 * `current`: see buildHandoff.
 */
export function storedHandoff(
  stored: readonly HistoryMessage[],
  whole: readonly HistoryMessage[],
  request: readonly HistoryMessage[],
  profileId: string,
  thread?: StoredThread,
  current: readonly string[] = [],
): ReturnType<typeof buildHandoff> {
  const handoff = buildHandoff(withAppliedCheckpoint(stored, request), profileId, thread, current)
  const applied = request.findLast((message) => message.role === "checkpoint")
  const last = whole.findLast((message) => message.role === "checkpoint")
  if (!handoff || !applied || !last || !applied.text.trim().endsWith(last.text.trim()) || stored.some((message) => message.id === last.id)) return handoff
  return buildHandoff([...stored, ...withAppliedCheckpoint([last], [applied])], profileId, thread, current) ?? handoff
}

export function promptHistory(prompt: LanguageModelV3Prompt): HistoryMessage[] {
  const last = prompt.findLastIndex((message) => message.role === "user" && !checkpointSummary(partText(message.content)))
  return prompt.slice(0, last < 0 ? 0 : last).flatMap((message): HistoryMessage[] => {
    if (message.role !== "user" && message.role !== "assistant") return []
    if (message.role === "assistant" && isLocalAssistant(message)) return []
    const text = partText(message.content, message.role === "assistant")
    if (!text && !(message.role === "assistant" && hasToolCall(message.content))) return []
    if (message.role === "user") {
      const summary = checkpointSummary(text)
      // A side question stays a boundary, without its text (it isn't part of the conversation).
      const id = string(message.providerOptions?.codexMultiuser?.messageId)
      return summary ? [{ role: "checkpoint", text: summary, ...(id ? { id } : {}), ...withRecent(trailingRecent(text)) }] : [{
        role: "user", text: userText(text), id: string(message.providerOptions?.codexMultiuser?.messageId),
      }]
    }
    const profileId = marker(message)?.profileId ?? message.content.map(marker).find((meta) => meta && !meta.local)?.profileId
    return [{ role: "assistant", text, profileId }]
  })
}

export function sessionHistory(messages: readonly unknown[], beforeUserId?: string): HistoryMessage[] | undefined {
  const end = beforeUserId ? messages.findIndex((entry) => {
    const value = record(entry)
    return value?.type === "user" && value.id === beforeUserId
  }) : messages.length
  if (end < 0) return
  return messages.slice(0, end).flatMap((entry): HistoryMessage[] => {
    const message = record(entry)
    const id = string(message?.id)
    if (!message) return []
    if (message.type === "user") {
      // Keep attachment-only user IDs as session boundaries without replaying the files.
      const text = string(message.text) ?? ""
      return [{ role: "user", text: userText(text), id }]
    }
    if (message.type === "assistant") {
      if (isLocalAssistant(message)) return []
      const text = partText(message.content, true)
      if (!text && !hasToolCall(message.content)) return []
      return [{ role: "assistant", text, id, profileId: string(record(message.model)?.providerID) }]
    }
    if (message.type === "compaction" && message.status === "completed" && typeof message.summary === "string" && message.summary.trim()) {
      const coverage = record(record(message.metadata)?.[COMPACTION_MARKER])
      return [{
        role: "checkpoint", id, text: message.summary, profileId: string(coverage?.profileId), threadId: string(coverage?.threadId),
        ...withRecent(string(message.recent) ?? string(record(message.metadata)?.recent)),
      }]
    }
    return []
  })
}

export function needsSessionHistory(prompt: readonly HistoryMessage[], stored?: StoredThread): boolean {
  return prompt.some((message) => message.role === "checkpoint" ||
    (message.role === "assistant" && (!stored || !message.profileId)))
}

/** What a digest says about itself, by whether Codex's own thread has the whole conversation. */
const DIGEST_NOTES = {
  covered: "Codex keeps this conversation's full context in its own thread, so no model call was made for this compaction. The sections below are a plain-text digest of the conversation for other models.",
  local: "No model call was made for this compaction. The sections below are a plain-text digest of the conversation.",
}
const MAX_DIGEST_CHARS = 12_000

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/**
 * The parts of an earlier checkpoint's summary that carry over into the next digest: its objective,
 * its active request, and its context (all of a summary another model wrote).
 */
function earlierDigest(summary: string | undefined): { objective?: string; active?: string; context?: string } {
  if (!summary) return {}
  const section = (name: string) => {
    const value = new RegExp(`^${name}\\n- (.*)$`, "m").exec(summary)?.[1]?.trim()
    return value && value !== "(none)" && !value.startsWith("(see ") ? value : undefined
  }
  const note = Object.values(DIGEST_NOTES).find((text) => summary.includes(text))
  const context = (note ? summary.slice(summary.indexOf(note) + note.length) : summary)
    .replace(/^### (Earlier \(from the previous summary\)|Since the previous summary)$/gm, "").trim()
  return { objective: section("## Objective"), active: section("### Active"), context: context || undefined }
}

/**
 * Compaction summary built without a model, in the section template OpenCode asks for: the chat's
 * objective, the latest request and the newest turns. An earlier checkpoint's objective carries
 * over, with the newest part of its context (no summary inside a summary).
 */
export function compactionDigest(messages: readonly any[], options: { coveredByCodex?: boolean; dropLastUser?: boolean } = {}): string {
  let history = messages.filter((message) => message?.role === "user" || message?.role === "assistant")
  // The last user message is OpenCode's own compaction request, when it comes as a model request.
  if (options.dropLastUser) history = history.slice(0, Math.max(0, history.findLastIndex((message) => message.role === "user")))
  let previous: string | undefined
  const turns: { user: boolean; text: string }[] = []
  for (const message of history) {
    const user = message.role === "user"
    if (!user && isLocalAssistant(message)) continue
    const text = partText(message.content, !user)
    const summary = user ? checkpointSummary(text) : undefined
    if (summary) previous = summary
    // Side questions, wake-ups and the plugin's notices are no part of the conversation.
    else if (user ? userText(text) : text) turns.push({ user, text })
  }
  const earlier = earlierDigest(previous)
  const users = turns.filter((turn) => turn.user)
  const objective = earlier.objective ?? (users[0] ? oneLine(users[0].text, 300) : "(none)")
  const latest = users.length ? oneLine(users.at(-1)!.text, 300) : earlier.active ?? "(none)"
  const lines = turns.map((turn) => `${turn.user ? "[User]" : "[Assistant]"}: ${turn.text}`)
  // At most a quarter of the room for the earlier summary: the new turns come first.
  const room = MAX_DIGEST_CHARS - (earlier.context ? MAX_DIGEST_CHARS / 4 : 0)
  const kept: string[] = []
  let total = 0
  for (const line of lines.toReversed()) {
    const cut = line.length > MAX_DIGEST_CHARS ? line.slice(0, MAX_DIGEST_CHARS) + TRUNCATED : line
    if (kept.length && total + cut.length + 2 > room) break
    kept.unshift(cut)
    total += cut.length + 2
  }
  const left = MAX_DIGEST_CHARS - total - 64
  const context = earlier.context && left > 200
    ? earlier.context.length > left ? `[...]${earlier.context.slice(-left)}` : earlier.context : undefined
  const see = "- (see Important Context)"
  // OpenCode's recent context starts at the first such pair of tags: not at one the conversation talks about.
  return [
    "## Objective", `- ${objective}`, "", "## Requirements", see, "", "## Decisions", see, "",
    "## Work State", "### Completed", see, "", "### Active", `- ${latest}`, "", "### Blocked", "- (none)", "",
    "## Next Move", "1. Continue from the latest user request.", "", "## Relevant Files", "- (none)", "",
    "## Important Context", `- ${options.coveredByCodex ? DIGEST_NOTES.covered : DIGEST_NOTES.local}`,
    ...(context ? ["", "### Earlier (from the previous summary)", context] : []),
    ...(kept.length ? ["", ...(context ? ["### Since the previous summary"] : []), ...kept] : []),
  ].join("\n").replace(/(<\/summary>\s*)<recent-context>/g, "$1[recent-context]")
}

export function compactionCoverage(history: readonly HistoryMessage[], profileId: string, stored?: StoredThread) {
  if (!stored?.lastTurnId) return
  const latest = history.findLast((message) => message.role === "assistant" || message.role === "checkpoint")
  if (latest?.profileId !== profileId) return
  if (latest.role === "checkpoint" && latest.threadId !== stored.threadId) return
  return { profileId, threadId: stored.threadId }
}

/**
 * The checkpoint a prompt starts from, when this plugin made it for the stored thread and Codex
 * wasn't compacted for it yet: its compaction message ID. OpenCode prepares a summary ahead of
 * time; only one applied to the prompt counts, so Codex compacts where OpenCode does.
 */
export function checkpointToCompact(prompt: readonly HistoryMessage[], history: readonly HistoryMessage[], profileId: string, stored?: StoredThread) {
  const applied = prompt.findLast((message) => message.role === "checkpoint")
  const made = history.findLast((message) => message.role === "checkpoint")
  if (!applied || !made?.id || !stored?.threadId || made.text.trim() !== applied.text.trim()) return
  if (made.profileId !== profileId || made.threadId !== stored.threadId || made.id === stored.compactionAttemptedFor ||
      (checkpointKey(applied) === stored.compactedCheckpoint &&
        (!applied.id || !stored.compactedCheckpointId || applied.id === stored.compactedCheckpointId))) return
  return made.id
}

function checkpointKey(message: HistoryMessage): string {
  return summaryKey(message.text)
}

export function summaryKey(summary: string): string {
  return createHash("sha256").update(summary.trim()).digest("hex")
}

function trimToBudget(lines: string[], budget: number): string[] {
  let total = 0
  let first = lines.length
  while (first > 0) {
    const cost = lines[first - 1].length + 2
    if (total + cost > budget) break
    total += cost
    first--
  }
  if (first === 0) return lines
  if (first === lines.length) {
    // Keep the tail of a single oversized message, preserving its role label.
    const latest = lines.at(-1)!
    const label = latest.slice(0, latest.indexOf("]") + 1)
    const available = budget - label.length - TRUNCATED.length - 4
    return available > 0 ? [`${label}${TRUNCATED}\n${latest.slice(-available)}`] : []
  }
  const tail = lines.slice(first)
  if (total + TRUNCATED.length + 2 <= budget) tail.unshift(TRUNCATED.trim())
  return tail
}

/** Claude Code's own summary in a checkpoint of the Claude plugin's, and the heading of the digest after it. */
const CLAUDE_SUMMARY_START = "# Claude Code's own summary\n"
const CLAUDE_SUMMARY_END = "\n\n# Digest\n"

/**
 * A checkpoint's summary cut to `room` characters (plus the marker). With Claude Code's own summary in
 * it, each of the two gets at least half: that one keeps its start (the request), the digest its end
 * (the newest part).
 */
function clipSummary(text: string, room: number): string {
  const at = text.includes(CLAUDE_SUMMARY_START) ? text.indexOf(CLAUDE_SUMMARY_END) : -1
  const body = room - CLAUDE_SUMMARY_END.length
  if (text.length <= room || at < 0 || body <= 0) return text.slice(0, room) + TRUNCATED
  const digest = text.slice(at + CLAUDE_SUMMARY_END.length)
  const forDigest = Math.min(digest.length, Math.max(body - at, Math.floor(body / 2)))
  return text.slice(0, body - forDigest) + TRUNCATED + CLAUDE_SUMMARY_END + digest.slice(digest.length - forDigest)
}

/**
 * A checkpoint for the handoff, at most `cap` characters. The recent messages are the newest part:
 * they are kept and the summary is cut instead, down to 40% of the room. Then they lose their start.
 */
function checkpointBlock(summary: string, recent: string | undefined, cap: number): string {
  const head = `[Conversation checkpoint]: ${summary}`
  const tail = recent ? `\n\n[Most recent messages before this point]:\n${recent}` : ""
  if (head.length + tail.length <= cap) return head + tail
  const room = Math.max(0, cap - TRUNCATED.length)
  const forHead = Math.min(head.length, Math.max(room - tail.length, Math.floor(room * 0.4)))
  if (tail.length <= room - forHead) return clipSummary(head, forHead) + tail
  return `${clipSummary(head, forHead)}\n${tail.slice(tail.length - Math.max(0, room - forHead - 1))}`
}

/** A checkpoint's recent context without the messages it ends with that Codex gets as its input anyway. */
function recentBefore(recent: string | undefined, current: readonly string[]): string | undefined {
  let rest = recent?.replace(/\r\n?/g, "\n").trimEnd() ?? ""
  const waiting = current.filter((text) => !isWakeText(text))
  while (rest) {
    // A whole message first: it can quote a wake-up. One of its own is never anyone's input.
    const message = waiting.length ? beforeEntry(rest, waiting.at(-1)!) : undefined
    const before = message ?? beforeEntry(rest, WAKE_TEXT)
    if (before === undefined) break
    if (message !== undefined) waiting.pop()
    rest = before
  }
  return rest || undefined
}

/** `current`: the texts of the user messages Codex gets after the handoff, oldest first. */
export function buildHandoff(history: readonly HistoryMessage[], profileId: string, stored?: StoredThread, current: readonly string[] = []): {
  text: string; checkpoint?: string
} | undefined {
  const coveredUser = stored?.lastCoveredUserMessageId ?? stored?.lastUserMessageId
  const lastCovered = stored?.lastTurnId ? history.findLastIndex((entry) => {
    if (entry.role === "assistant") return entry.profileId === profileId
    if (entry.role === "user") return !!coveredUser && entry.id === coveredUser
    return entry.threadId === stored.threadId || checkpointKey(entry) === stored.handoffCheckpoint
  }) : -1
  const unseen = history.slice(lastCovered + 1)
  const checkpoint = unseen.findLastIndex((entry) => entry.role === "checkpoint")
  const saved = checkpoint < 0 ? undefined : unseen[checkpoint]
  const conversational = unseen.slice(checkpoint + 1)
  const hasOtherModel = conversational.some((entry) => entry.role === "assistant" &&
    (stored?.lastTurnId ? !!entry.profileId && entry.profileId !== profileId : true))
  if (!saved && !hasOtherModel) return

  const lines = conversational.flatMap((entry) => entry.text
    ? [`[Historical ${entry.role}]: ${entry.text}`] : [])
  let budget = LIMIT - HEADER.length
  let pinned: string | undefined
  if (saved) {
    const later = lines.reduce((total, line) => total + line.length + 2, 0)
    const cap = Math.max(Math.floor(budget * 0.6), budget - later) - 2
    pinned = checkpointBlock(saved.shown ?? saved.text, conversational.length ? saved.recent : recentBefore(saved.recent, current), cap)
    budget -= pinned.length + 2
  }
  const content = trimToBudget(lines, budget)
  // Without halves of a character (an emoji cut in two): Codex refuses a request with one.
  return { text: [HEADER, ...(pinned ? [pinned] : []), ...content].join("\n\n").replace(/\p{Cs}/gu, ""), checkpoint: saved && checkpointKey(saved) }
}

/**
 * The request ends with results of OpenCode tools this profile's Codex called, with nothing after
 * them: a turn's continuation (a new message from the user would follow the results).
 */
export function endsWithOwnToolResults(prompt: LanguageModelV3Prompt, profileId: string): boolean {
  const messages = prompt.filter((message) => message.role !== "system")
  if (messages.at(-1)?.role !== "tool") return false
  for (let i = messages.length - 2; i >= 0; i--) {
    const message = messages[i]
    if (message.role === "tool") continue
    if (message.role !== "assistant") return false
    if (isLocalAssistant(message)) continue
    const own = marker(message)?.profileId === profileId ||
      message.content.some((part) => !isLocalPart(part) && marker(part)?.profileId === profileId)
    return own && message.content.some((part) => part.type === "tool-call")
  }
  return false
}
