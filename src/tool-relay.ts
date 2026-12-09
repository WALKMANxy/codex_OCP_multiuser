import type { LanguageModelV3CallOptions, LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { DynamicToolFunctionSpec, DynamicToolNamespaceSpec, DynamicToolOutputItem } from "./protocol.js"

export const TOOL_NAMESPACE = "opencode"
export const TOOL_TIMEOUT_MS = 15 * 60_000
export const TOOL_UNAVAILABLE = "This OpenCode tool is unavailable in the current step. Continue without it."
const NATIVE_TOOLS = new Set([
  "read", "write", "edit", "multiedit", "apply_patch", "patch", "bash", "shell", "grep", "glob",
  "ls", "list", "webfetch", "websearch", "todowrite", "todoread", "invalid",
])

/** Relayed tools that only read or ask: they never need a codex.tool grant. */
const READ_ONLY_RELAYED = new Set(["question", "skill"])

/** In Ask and Plan, relayed tools that can change state or run things need a codex.tool grant. */
export function relayNeedsGrant(mode: string | undefined, tool: string) {
  return (mode === "ask" || mode === "plan") && !READ_ONLY_RELAYED.has(tool.toLowerCase())
}

export function isRelayedTool(name: string) {
  return !NATIVE_TOOLS.has(name.toLowerCase()) && !/session_move|^opencode_/i.test(name)
}

function description(name: string, value?: string): string {
  const base = value?.trim() || `OpenCode tool: ${name}`
  if (name === "subagent" || name === "task") {
    return `${base}\n\nRuns a real OpenCode subagent (it shows in OpenCode's agent list). Optional model: "<provider>/<modelID>".` +
      "\n\nAssistants and accounts the user names (a Claude, Codex or Antigravity profile such as \"claude1\" or \"work\", " +
      "Gemini, Antigravity, ...) are OpenCode providers: delegate work to them only through this tool, with the exact model " +
      "reference. Unless the user gave one, look it up first: in Code Mode, search({ query: \"model search\" }) finds " +
      "tools.opencode.models. If no configured provider matches, ask the user. Don't delegate by running their command-line " +
      "tools (claude, codex, agy, ...): that bypasses OpenCode's sessions and approvals."
  }
  if (name === "question") return `${base}\n\nShows OpenCode's question prompt and returns the user's answer.`
  if (name === "execute") return `${base}\n\nOpenCode Code Mode JavaScript runtime. Use search({ query }) to discover tools.`
  return base
}

export function snapshotTools(tools: LanguageModelV3CallOptions["tools"]): {
  spec?: DynamicToolNamespaceSpec; names: Record<string, string>
} {
  const functions: DynamicToolFunctionSpec[] = []
  const names = new Map<string, string>()
  for (const tool of [...tools ?? []].sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
    if (tool.type !== "function" || !isRelayedTool(tool.name)) continue
    const base = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "tool"
    let safe = base
    for (let n = 2; names.has(safe); n++) safe = `${base}_${n}`
    names.set(safe, tool.name)
    functions.push({
      type: "function", name: safe, description: description(tool.name, tool.description),
      inputSchema: tool.inputSchema,
    })
  }
  const spec = functions.length ? {
    type: "namespace" as const, name: TOOL_NAMESPACE, description: "Tools executed by OpenCode.", tools: functions,
  } : undefined
  return { spec, names: Object.fromEntries(names) }
}

export function availableTools(options: LanguageModelV3CallOptions): Set<string> {
  if (options.toolChoice?.type === "none") return new Set()
  const forced = options.toolChoice?.type === "tool" ? options.toolChoice.toolName : undefined
  return new Set(options.tools?.filter((tool) => tool.type === "function" && isRelayedTool(tool.name) && (!forced || forced === tool.name)).map((tool) => tool.name))
}

export function resultFromPrompt(prompt: LanguageModelV3Prompt, expected: ReadonlySet<string>) {
  const results = new Map<string, LanguageModelV3ToolResultOutput>()
  let latest = -1
  for (let index = prompt.length - 1; index >= 0; index--) {
    const message = prompt[index]
    if (message.role !== "tool" && message.role !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool-result" || !expected.has(part.toolCallId) || results.has(part.toolCallId)) continue
      latest = Math.max(latest, index)
      results.set(part.toolCallId, part.output)
    }
    if (results.size === expected.size) break
  }
  return { results, following: latest < 0 ? [] : prompt.slice(latest + 1).filter((message) => message.role === "user") }
}

export const TOOL_RESULT_LOST = "OpenCode compacted the conversation and this tool's result could not be recovered. Run the tool again if you still need it."

/**
 * Finished tool results from OpenCode's stored session messages, by tool call ID: a compaction can
 * drop them from the next request's prompt, but the stored tool parts keep them.
 */
export function storedToolResults(messages: readonly unknown[], ids: ReadonlySet<string>) {
  const results = new Map<string, LanguageModelV3ToolResultOutput>()
  for (let index = messages.length - 1; index >= 0 && results.size < ids.size; index--) {
    const content = (messages[index] as { content?: unknown } | null)?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type !== "tool" || typeof part.id !== "string" || !ids.has(part.id) || results.has(part.id)) continue
      const output = storedOutput(part.state)
      if (output) results.set(part.id, output)
    }
  }
  return results
}

function storedOutput(state: any): LanguageModelV3ToolResultOutput | undefined {
  if (state?.status === "error") {
    const message = typeof state.error?.message === "string" && state.error.message ? state.error.message : "The OpenCode tool failed."
    return { type: "error-text", value: message }
  }
  if (state?.status !== "completed" || !Array.isArray(state.content)) return
  const value = state.content.flatMap((part: any): Extract<LanguageModelV3ToolResultOutput, { type: "content" }>["value"] => {
    if (part?.type === "text" && typeof part.text === "string") return [{ type: "text", text: part.text }]
    if (part?.type !== "file" || typeof part.uri !== "string") return []
    return typeof part.mime === "string" && part.mime.startsWith("image/")
      ? [{ type: "image-url", url: part.uri }]
      : [{ type: "file-url", url: part.uri }]
  })
  return { type: "content", value: value.length ? value : [{ type: "text", text: "" }] }
}

export function toolFailure(text: string) {
  return { success: false, contentItems: [{ type: "inputText", text }] }
}

export function toolResponse(output: LanguageModelV3ToolResultOutput | undefined): {
  success: boolean; contentItems: DynamicToolOutputItem[]
} {
  if (!output) return { success: false, contentItems: [{ type: "inputText", text: "OpenCode returned no tool result." }] }
  if (output.type === "content") {
    const contentItems = output.value.map((part): DynamicToolOutputItem => {
      if (part.type === "text") return { type: "inputText", text: part.text }
      if (part.type === "image-url") return { type: "inputImage", imageUrl: part.url }
      if (part.type === "image-data" || (part.type === "file-data" && part.mediaType.startsWith("image/"))) {
        return { type: "inputImage", imageUrl: `data:${part.mediaType};base64,${part.data}` }
      }
      return { type: "inputText", text: part.type === "file-url" ? `[Attachment: ${part.url}]` : "[Attachment]" }
    })
    return { success: true, contentItems }
  }
  if (output.type === "execution-denied") {
    return { success: false, contentItems: [{ type: "inputText", text: output.reason || "Tool execution denied." }] }
  }
  return {
    success: output.type === "json" || output.type === "text",
    contentItems: [{ type: "inputText", text: output.type === "json" || output.type === "error-json" ? JSON.stringify(output.value) : output.value }],
  }
}
