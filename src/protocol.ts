/**
 * The slice of the `codex app-server` protocol this plugin uses, hand-trimmed from the bindings
 * generated with `codex app-server generate-ts --experimental` (codex-cli 0.174.0). Unknown
 * fields are tolerated everywhere: the server adds fields between releases.
 */

export type RequestId = string | number

export interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface IncomingMessage {
  readonly id?: RequestId
  readonly method?: string
  readonly params?: any
  readonly result?: any
  readonly error?: JsonRpcError
}

export interface InitializeResponse {
  readonly userAgent: string
  readonly codexHome: string
  readonly platformFamily?: string
  readonly platformOs?: string
}

export type ReasoningEffort = string
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access"
export type AskForApproval = "untrusted" | "on-request" | "never"

export type UserInput =
  | { readonly type: "text"; readonly text: string; readonly text_elements: readonly unknown[] }
  | { readonly type: "image"; readonly url: string }
  | { readonly type: "localImage"; readonly path: string }

export interface DynamicToolFunctionSpec {
  readonly type: "function"
  readonly name: string
  readonly description: string
  readonly inputSchema: unknown
  readonly deferLoading?: boolean
}

export interface DynamicToolNamespaceSpec {
  readonly type: "namespace"
  readonly name: string
  readonly description: string
  readonly tools: readonly DynamicToolFunctionSpec[]
}

export type DynamicToolSpec = DynamicToolFunctionSpec | DynamicToolNamespaceSpec

export type DynamicToolOutputItem =
  | { readonly type: "inputText"; readonly text: string }
  | { readonly type: "inputImage"; readonly imageUrl: string }

export interface CollaborationMode {
  readonly mode: "plan" | "default"
  readonly settings: {
    readonly model: string
    readonly reasoning_effort: ReasoningEffort | null
    readonly developer_instructions: string | null
  }
}

export interface ThreadInfo {
  readonly id: string
  readonly ephemeral?: boolean
  readonly model?: string
  readonly cwd?: string
  readonly status?: { readonly type: string }
}

export interface ThreadStartResponse {
  readonly thread: ThreadInfo
  readonly model: string
  readonly reasoningEffort?: ReasoningEffort | null
}

export interface TurnInfo {
  readonly id: string
  readonly status: "completed" | "interrupted" | "failed" | "inProgress"
  readonly error: TurnError | null
}

export interface TurnError {
  readonly message: string
  readonly codexErrorInfo: unknown
  readonly additionalDetails?: string | null
}

export interface FileUpdateChange {
  readonly path: string
  readonly kind: { readonly type: "add" | "delete" | "update"; readonly move_path?: string | null }
  readonly diff: string
}

/** Thread items; only the fields the translator reads are listed. */
export type ThreadItem =
  | { readonly type: "userMessage"; readonly id: string }
  | { readonly type: "agentMessage"; readonly id: string; readonly text: string; readonly phase?: string | null }
  | { readonly type: "reasoning"; readonly id: string; readonly summary: readonly string[]; readonly content: readonly string[] }
  | { readonly type: "plan"; readonly id: string; readonly text: string }
  | {
      readonly type: "commandExecution"
      readonly id: string
      readonly command: string
      readonly cwd: string
      readonly status: string
      readonly aggregatedOutput: string | null
      readonly exitCode: number | null
      readonly durationMs: number | null
    }
  | { readonly type: "fileChange"; readonly id: string; readonly changes: readonly FileUpdateChange[]; readonly status: string }
  | {
      readonly type: "mcpToolCall"
      readonly id: string
      readonly server: string
      readonly tool: string
      readonly status: string
      readonly arguments: unknown
      readonly result: { readonly content: readonly unknown[]; readonly structuredContent?: unknown } | null
      readonly error: { readonly message: string } | null
    }
  | {
      readonly type: "dynamicToolCall"
      readonly id: string
      readonly namespace: string | null
      readonly tool: string
      readonly arguments: unknown
      readonly status: string
    }
  | { readonly type: "webSearch"; readonly id: string; readonly query: string; readonly action?: any }
  | { readonly type: "collabAgentToolCall"; readonly id: string; readonly tool: string; readonly status: string; readonly prompt?: string | null; readonly receiverThreadIds?: readonly string[] }
  | { readonly type: "subAgentActivity"; readonly id: string; readonly kind: string; readonly agentThreadId: string; readonly agentPath?: string }
  | { readonly type: "imageView"; readonly id: string; readonly path: string }
  | { readonly type: "imageGeneration"; readonly id: string; readonly [key: string]: unknown }
  | { readonly type: "contextCompaction"; readonly id: string }
  | { readonly type: "enteredReviewMode" | "exitedReviewMode"; readonly id: string; readonly review: string }
  | { readonly type: "hookPrompt" | "functionCallOutput" | "sleep"; readonly id: string }

export interface TokenUsageBreakdown {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens?: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
}

export interface ThreadTokenUsage {
  readonly total: TokenUsageBreakdown
  readonly last: TokenUsageBreakdown
  readonly modelContextWindow: number | null
}

export interface RateLimitWindow {
  readonly usedPercent: number
  readonly windowDurationMins: number | null
  readonly resetsAt: number | null
}

export interface RateLimitSnapshot {
  readonly limitId: string | null
  readonly primary: RateLimitWindow | null
  readonly secondary: RateLimitWindow | null
  readonly credits?: { readonly hasCredits: boolean; readonly unlimited: boolean; readonly balance: string | null } | null
  readonly planType?: string | null
  readonly rateLimitReachedType?: string | null
}

export interface ModelInfo {
  readonly id: string
  readonly model: string
  readonly displayName: string
  readonly description?: string
  readonly hidden: boolean
  readonly supportedReasoningEfforts: readonly { readonly reasoningEffort: ReasoningEffort; readonly description?: string }[]
  readonly defaultReasoningEffort: ReasoningEffort
  readonly inputModalities?: readonly string[]
  readonly serviceTiers?: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
  readonly isDefault: boolean
}

export type Account =
  | { readonly type: "apiKey" }
  | { readonly type: "chatgpt"; readonly email: string | null; readonly planType: string; readonly workspaceName?: string | null }
  | { readonly type: string; readonly [key: string]: unknown }

export interface GetAccountResponse {
  readonly account: Account | null
  readonly requiresOpenaiAuth: boolean
}

export type LoginAccountResponse =
  | { readonly type: "apiKey" }
  | { readonly type: "chatgpt"; readonly loginId: string; readonly authUrl: string }
  | { readonly type: "chatgptDeviceCode"; readonly loginId: string; readonly verificationUrl: string; readonly userCode: string }

/** Methods the plugin may send. Everything else is refused before it is written (see PLAN.md §11). */
export const ALLOWED_CLIENT_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "thread/start",
  "thread/resume",
  "thread/read",
  "thread/turns/list",
  "thread/name/set",
  "thread/unsubscribe",
  "thread/compact/start",
  "thread/sample",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/terminate",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "model/list",
  "account/read",
  "account/login/start",
  "account/login/cancel",
  "account/logout",
  "account/rateLimits/read",
  "config/read",
  "collaborationMode/list",
  "windowsSandbox/readiness",
  "windowsSandbox/setupStart",
])

/** Notifications the plugin never needs (sent as `optOutNotificationMethods`). */
export const OPT_OUT_NOTIFICATIONS: readonly string[] = [
  "turn/moderationMetadata",
  "remoteControl/status/changed",
  "rawResponseItem/completed",
  "rawResponse/completed",
  "fs/changed",
  "fuzzyFileSearch/sessionUpdated",
  "fuzzyFileSearch/sessionCompleted",
  "thread/realtime/started",
  "thread/realtime/itemAdded",
  "thread/realtime/item/started",
  "thread/realtime/item/transcript/delta",
  "thread/realtime/item/completed",
  "thread/realtime/transcript/delta",
  "thread/realtime/transcript/done",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/sdp",
  "thread/realtime/error",
  "thread/realtime/closed",
  "thread/search/partial",
  "process/outputDelta",
  "process/exited",
  "command/exec/outputDelta",
]
