import { randomUUID } from "node:crypto"
import type {
  LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Content, LanguageModelV3StreamPart,
  LanguageModelV3Usage, SharedV3ProviderMetadata,
} from "@ai-sdk/provider"
import { AppServerError, type AppServerClient } from "./app-server-client.js"
import { approvalFor, approvalReply, isApproval, record, type ApprovalInput, type ApprovalMethod, type Decision } from "./approvals.js"
import { redactSecrets } from "./debug-stream.js"
import type { RequestId, ThreadItem, ThreadStartResponse, ThreadTokenUsage, TurnInfo, UserInput } from "./protocol.js"
import type { ApprovalMode, ProfileInfo, ResolveProfilesOptions } from "./registry.js"
import { modePolicy, turnSandbox } from "./sandbox.js"
import type { ServerLease, ServerManager } from "./server-manager.js"
import { ThreadStore, type StoredThread } from "./thread-store.js"
import { TurnTranslator } from "./turn-translator.js"

const THREAD_IDLE_MS = 30 * 60_000
const INTERRUPT_TIMEOUT_MS = 10_000

type Part = LanguageModelV3StreamPart
type Finish = Extract<Part, { type: "finish" }>
type Controller = ReadableStreamDefaultController<Part>
type TurnSettings = { model: string; effort?: string; cwd: string; fast: boolean; mode: ApprovalMode }
type SessionDetails = { title?: string; cwd?: string }
type Selection = { model: string; effort?: string; fast: boolean; mode?: ApprovalMode }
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
  modelContext?(profile: ProfileInfo, model: string, window: number): void
  unauthorized?(profile: ProfileInfo): void
  assertPermission?(input: ApprovalInput): Promise<void>
  cancelPermission?(sessionId: string, approvalId: string): Promise<void>
  onBackgroundError?(error: unknown): void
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
  readonly sessionId?: string
  readonly controller: Controller
  readonly started: ReturnType<typeof deferred<boolean>>
  readonly done: ReturnType<typeof deferred<void>>
  readonly steered: Map<string, Promise<boolean>>
  readonly early: { method: string; params: any; id?: RequestId }[]
  readonly approvalItems: Map<string, ThreadItem>
  readonly approvals: Map<RequestId, { approvalId: string; threadId: string; method: ApprovalMethod; params: Record<string, unknown> }>
  readonly children: Map<string, string | undefined>
  agent?: string
  title?: string
  userMessageId?: string
  stored?: StoredThread
  handle?: Handle
  lease?: ServerLease
  turnId?: string
  translator?: TurnTranslator
  usage?: ThreadTokenUsage["last"]
  outputTokens?: number
  reasoningTokens?: number
  finishing?: boolean
  interrupted?: boolean
  interruptTimer?: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
  cancelled?: boolean
}

function usageFor(last?: ThreadTokenUsage["last"], output = last?.outputTokens, reasoning = last?.reasoningOutputTokens): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: last?.inputTokens,
      noCache: last && Math.max(0, last.inputTokens - last.cachedInputTokens - (last.cacheWriteInputTokens ?? 0)),
      cacheRead: last?.cachedInputTokens,
      cacheWrite: last?.cacheWriteInputTokens,
    },
    outputTokens: {
      total: output,
      text: output === undefined ? undefined : Math.max(0, output - (reasoning ?? 0)),
      reasoning,
    },
  }
}

function textInput(text: string): UserInput {
  return { type: "text", text, text_elements: [] }
}

function latestInput(options: LanguageModelV3CallOptions): { input: UserInput[]; id?: string } {
  const user = options.prompt.findLast((message) => message.role === "user")
  const input: UserInput[] = []
  for (const part of user?.content ?? []) {
    if (part.type === "text") input.push(textInput(part.text))
    else if (part.type === "file" && part.mediaType.startsWith("image/")) {
      const url = part.data instanceof URL ? part.data.href
        : `data:${part.mediaType};base64,${typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64")}`
      input.push({ type: "image", url })
    }
  }
  const metadataId = user?.providerOptions?.codexMultiuser?.messageId
  return { input, id: options.headers?.["x-opencode-user-message-id"] ?? (typeof metadataId === "string" ? metadataId : undefined) }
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

function marker(profileId: string): SharedV3ProviderMetadata {
  return { [profileId]: { codexMultiuser: true } }
}

export class CodexBridge {
  private readonly threads: ThreadStore
  private readonly active = new Map<string, Run>()
  private readonly handles = new Map<string, Handle>()
  private readonly routes = new Map<AppServerClient, Map<string, Run>>()
  private readonly steeredMessages = new Map<string, Set<string>>()
  private readonly unsubscribe: () => void
  private disposed = false

  constructor(private readonly servers: ServerManager, private readonly options: BridgeOptions) {
    this.threads = new ThreadStore(options.paths)
    this.unsubscribe = servers.subscribe({
      notification: (_, client, method, params) => {
        const run = this.routes.get(client)?.get(params?.threadId)
        if (!run || run.finishing) return
        if (!run.turnId) run.early.push({ method, params })
        else this.notification(run, method, params)
      },
      request: (_, client, id, method, params) => {
        if (method === "applyPatchApproval" || method === "execCommandApproval") {
          client.respond(id, { decision: { denied: { rejection: "Use a Codex v2 thread for OpenCode approvals." } } })
          return true
        }
        if (!isApproval(method)) return false
        const run = this.routes.get(client)?.get(params?.threadId)
        if (!run || run.interrupted || run.finishing) client.respond(id, approvalReply(method, record(params) ?? {}, "cancel"))
        else if (!run.turnId) run.early.push({ method, params, id })
        else this.approve(run, id, method, params)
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
      },
    })
  }

  private key(profileId: string, sessionId: string): string {
    return `${profileId}:${sessionId}`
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
              parts.set(value.id, { type: value.type === "text-delta" ? "text" : "reasoning", text: (prior?.text ?? "") + value.delta })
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
    const kind = options.headers?.["x-opencode-request-kind"]
    const sessionId = !generate && kind !== "generate" ? options.headers?.["x-opencode-session-id"] : undefined
    const key = this.key(profile.id, sessionId || randomUUID())
    let run: Run
    const stream = new ReadableStream<Part>({
      start: (controller) => {
        run = {
          key, profile, sessionId, controller, started: deferred<boolean>(), done: deferred<void>(),
          early: [], steered: new Map(), approvalItems: new Map(), approvals: new Map(), children: new Map(),
          agent: options.headers?.["x-opencode-agent"] || undefined,
        }
        const onAbort = () => this.interrupt(run)
        options.abortSignal?.addEventListener("abort", onAbort, { once: true })
        run.cleanupAbort = () => options.abortSignal?.removeEventListener("abort", onAbort)
        run.interrupted = options.abortSignal?.aborted
        controller.enqueue({ type: "stream-start", warnings: [] })
        void this.execute(run, modelId, options).catch((error) => this.finish(run, undefined, error))
      },
      cancel: () => {
        run.cancelled = true
        this.interrupt(run)
      },
    })
    return { stream }
  }

  private async execute(run: Run, modelId: string, options: LanguageModelV3CallOptions): Promise<void> {
    if (this.disposed) throw new Error("Codex bridge has stopped")
    const kind = options.headers?.["x-opencode-request-kind"]
    const { input, id } = latestInput(options)
    run.userMessageId = id
    if (kind === "title" || kind === "compaction") {
      const text = input.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
      this.localText(run, kind === "title" ? chatTitle(text) : compactionDigest([text]))
      return this.finish(run)
    }
    if (run.interrupted || !input.length) return this.finish(run)
    if (id && this.steeredMessages.get(run.key)?.has(id)) {
      this.steeredMessages.get(run.key)?.delete(id)
      return this.finish(run)
    }
    while (true) {
      const active = this.active.get(run.key)
      if (!active) break
      if (id && active.userMessageId === id) {
        const accepted = await active.started.promise
        await active.done.promise
        if (accepted || run.interrupted) return this.finish(run)
        continue
      }
      if (!active.finishing && await this.steerRun(active, input, id, run)) {
        await active.done.promise
        if (id) this.steeredMessages.get(run.key)?.delete(id)
        return this.finish(run)
      }
      await active.done.promise
      if (run.interrupted) return this.finish(run)
    }
    this.active.set(run.key, run)
    const prepared = async () => {
      try {
        await this.prepare(run, modelId, options, input)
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

  private async prepare(run: Run, modelId: string, options: LanguageModelV3CallOptions, input: UserInput[]) {
    const settings = await this.options.selection(run.profile, modelId, options.headers?.["x-opencode-variant"], run.sessionId, run.agent)
    const session = run.sessionId ? await this.options.session?.(run.sessionId).catch(() => undefined) : undefined
    run.title = session?.title
    const desired: TurnSettings = { ...settings, mode: settings.mode ?? "ask", cwd: session?.cwd ?? this.options.cwd }
    if (run.interrupted || this.disposed) return this.finish(run)
    if (this.options.profileActive && !this.options.profileActive(run.profile)) throw new Error("The Codex profile is no longer active")
    run.lease = await this.servers.acquire(run.profile)
    if (run.interrupted || this.disposed) return this.finish(run)
    const { client } = run.lease
    if (run.sessionId) run.stored = await this.threads.get(run.profile.id, run.sessionId)
    if (run.userMessageId && run.stored?.lastUserMessageId === run.userMessageId) return this.finish(run)
    const handle = await this.resolveThread(run, client, desired)
    run.handle = handle
    clearTimeout(handle.idle)
    if (run.interrupted || this.disposed) return this.finish(run)
    let routes = this.routes.get(client)
    if (!routes) this.routes.set(client, routes = new Map())
    routes.set(handle.threadId, run)
    const previous = handle.settings
    const plan = desired.mode === "plan"
    const updatePlan = plan !== handle.plan || (plan && (desired.model !== previous.model || desired.effort !== previous.effort))
    const { turn } = await client.request<{ turn: TurnInfo }>("turn/start", {
      threadId: handle.threadId,
      input,
      ...(run.userMessageId ? { clientUserMessageId: run.userMessageId } : {}),
      ...(desired.model === previous.model ? {} : { model: desired.model }),
      ...(desired.effort === previous.effort || !desired.effort ? {} : { effort: desired.effort }),
      ...(desired.cwd === previous.cwd ? {} : { cwd: desired.cwd }),
      ...(desired.fast === previous.fast ? {} : { serviceTier: desired.fast ? "priority" : "default" }),
      ...(desired.mode === previous.mode ? {} : {
        sandboxPolicy: turnSandbox(desired.mode), approvalPolicy: modePolicy(desired.mode).approvalPolicy, approvalsReviewer: "user",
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
    run.translator = new TurnTranslator({ threadId: handle.threadId, turnId: turn.id })
    run.turnId = turn.id
    run.started.resolve(true)
    const early = run.early.splice(0)
    for (const { method, params, id } of early) {
      if (id !== undefined && isApproval(method)) {
        if (run.finishing || run.interrupted) client.respond(id, approvalReply(method, record(params) ?? {}, "cancel"))
        else this.approve(run, id, method, params)
      } else if (!run.finishing) this.notification(run, method, params)
    }
    if (!run.finishing && turn.status !== "inProgress") void this.finish(run, turn)
    if (run.interrupted && !run.finishing) this.sendInterrupt(run)
  }

  private async resolveThread(run: Run, client: AppServerClient, desired: TurnSettings): Promise<Handle> {
    const existing = this.handles.get(run.key)
    if (existing?.client === client && existing.threadId === run.stored?.threadId) return existing
    const settings = {
      model: desired.model, cwd: desired.cwd, approvalsReviewer: "user", ...modePolicy(desired.mode),
      serviceTier: desired.fast ? "priority" : "default",
      config: { model_reasoning_summary: "auto", ...(desired.effort ? { model_reasoning_effort: desired.effort } : {}) },
    }
    let response: ThreadStartResponse & { initialTurnsPage?: { data: TurnInfo[] } | null; collaborationMode?: { mode: string } }
    if (run.stored) {
      response = await client.request("thread/resume", {
        ...settings, threadId: run.stored.threadId, excludeTurns: true,
        initialTurnsPage: { limit: 1, itemsView: "notLoaded" },
      })
      if (response.thread?.id !== run.stored.threadId) throw new Error("Codex resumed a different thread ID")
      const latest = response.initialTurnsPage?.data?.[0]
      if (latest && latest.id !== run.stored.lastTurnId) {
        this.localText(run, "Continued in Codex since your last message; Codex has that context.", "reasoning")
      }
    } else {
      response = await client.request("thread/start", { ...settings, ephemeral: !run.sessionId })
      if (!response.thread?.id) throw new Error("Codex did not return a thread ID")
      if (run.sessionId) {
        run.stored = { threadId: response.thread.id }
        await this.threads.set(run.profile.id, run.sessionId, run.stored)
      }
    }
    const handle: Handle = {
      client, threadId: response.thread.id, settings: desired, ephemeral: !run.sessionId, plan: response.collaborationMode?.mode === "plan",
    }
    if (run.sessionId) this.handles.set(run.key, handle)
    return handle
  }

  private notification(run: Run, method: string, params: any) {
    const root = run.handle?.threadId
    const threadId = params.threadId as string
    const child = threadId !== root
    if (method === "serverRequest/resolved") {
      if (run.approvals.get(params.requestId)?.threadId === threadId) this.withdrawApproval(run, params.requestId, false)
      return
    }
    const turnId = params.turnId ?? params.turn?.id
    if (child && run.children.has(threadId) && typeof turnId === "string" &&
        (method === "turn/started" || !run.children.get(threadId))) run.children.set(threadId, turnId)
    if (turnId !== (child ? run.children.get(threadId) : run.turnId) && method !== "thread/settings/updated") return
    if ((method === "item/started" || method === "item/completed") && run.handle) {
      const observed = params.item
      const childIds = observed?.type === "collabAgentToolCall" ? observed.receiverThreadIds
        : observed?.type === "subAgentActivity" ? [observed.agentThreadId] : undefined
      if (Array.isArray(childIds)) {
        const routes = this.routes.get(run.handle.client)
        for (const id of childIds) {
          if (typeof id !== "string" || !id || routes?.has(id)) continue
          routes?.set(id, run)
          run.children.set(id, undefined)
        }
      }
    }
    if (method === "item/started" && (params.item?.type === "commandExecution" || params.item?.type === "fileChange")) {
      run.approvalItems.set(`${threadId}\0${params.item.id}`, params.item)
    } else if (method === "item/completed") run.approvalItems.delete(`${threadId}\0${params.item?.id}`)
    if (child) {
      if (method === "turn/completed") {
        for (const [id, pending] of run.approvals) if (pending.threadId === threadId) this.withdrawApproval(run, id, true)
      }
      return
    }
    if (method === "thread/tokenUsage/updated") {
      const usage = params.tokenUsage as ThreadTokenUsage | undefined
      if (usage?.last) {
        run.usage = usage.last
        run.outputTokens = (run.outputTokens ?? 0) + usage.last.outputTokens
        run.reasoningTokens = (run.reasoningTokens ?? 0) + usage.last.reasoningOutputTokens
      }
      if (usage?.modelContextWindow && run.handle) this.options.modelContext?.(run.profile, run.handle.settings.model, usage.modelContextWindow)
    } else if (method === "turn/completed") {
      void this.finish(run, params.turn)
    } else {
      for (const part of run.translator?.handle(method, params) ?? []) this.emit(run, part)
    }
  }

  private approve(run: Run, id: RequestId, method: ApprovalMethod, raw: unknown): void {
    const client = run.handle?.client
    if (!client || run.approvals.has(id)) return
    const params = record(raw) ?? {}
    const { sessionId } = run
    const { assertPermission } = this.options
    const threadId = typeof params.threadId === "string" ? params.threadId : ""
    const ownerTurn = threadId === run.handle?.threadId ? run.turnId : run.children.get(threadId)
    const item = typeof params.itemId === "string" ? run.approvalItems.get(`${threadId}\0${params.itemId}`) : undefined
    const approval = ownerTurn && (params.turnId === ownerTurn ||
      (method === "mcpServer/elicitation/request" && params.turnId == null)) ? approvalFor(method, params, item) : undefined
    if (!sessionId || !assertPermission || !approval || (method === "item/permissions/requestApproval" && typeof params.itemId !== "string")) {
      client.respond(id, approvalReply(method, params, "decline"))
      return
    }
    const approvalId = randomUUID()
    const pending = { approvalId, threadId, method, params }
    run.approvals.set(id, pending)
    const answer = (decision: Decision) => {
      if (run.approvals.get(id) !== pending) return
      run.approvals.delete(id)
      client.respond(id, approvalReply(method, params, decision))
    }
    void (async () => {
      for (const { action, resources, save: canSave } of approval.requirements) {
        if (run.approvals.get(id) !== pending) return
        const save = canSave === false ? [] : resources.filter((resource) => !/[*?]/.test(resource))
        const source = randomUUID()
        await assertPermission({
          sessionID: sessionId, agent: run.agent, action, resources,
          ...(save.length ? { save } : {}),
          metadata: { ...approval.metadata, codexApprovalId: approvalId },
          source: { type: "tool", messageID: `codex-approval-${source}`, id: source },
        })
      }
      answer("accept")
    })().catch((error: unknown) => {
      const outcome = record(error)
      const stillPending = run.approvals.get(id) === pending
      const declined = outcome?._tag === "Tool.Error"
      answer(declined ? "decline" : "cancel")
      if (stillPending && !declined) this.interrupt(run)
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
    if (run.cancelled) return
    if ("providerMetadata" in part || !["error", "raw", "response-metadata", "stream-start"].includes(part.type)) {
      const metadata = "providerMetadata" in part ? part.providerMetadata : undefined
      const own = metadata?.[run.profile.id]
      run.controller.enqueue({ ...part, providerMetadata: { ...metadata, [run.profile.id]: { ...own, codexMultiuser: true } } } as Part)
    } else run.controller.enqueue(part)
  }

  private localText(run: Run, text: string, type: "text" | "reasoning" = "text") {
    const id = randomUUID()
    this.emit(run, { type: `${type}-start`, id })
    this.emit(run, { type: `${type}-delta`, id, delta: text })
    this.emit(run, { type: `${type}-end`, id })
  }

  private async finish(run: Run, turn?: TurnInfo, error?: unknown): Promise<void> {
    if (run.finishing) return
    run.finishing = true
    run.started.resolve(false)
    run.cleanupAbort?.()
    clearTimeout(run.interruptTimer)
    const handle = run.handle
    if (handle) this.routes.get(handle.client)?.delete(handle.threadId)
    if (handle) for (const id of run.children.keys()) this.routes.get(handle.client)?.delete(id)
    for (const id of run.approvals.keys()) this.withdrawApproval(run, id, true)
    for (const request of run.early.splice(0)) {
      if (request.id !== undefined && isApproval(request.method)) {
        handle?.client.respond(request.id, approvalReply(request.method, record(request.params) ?? {}, "cancel"))
      }
    }
    if (!run.cancelled) {
      for (const part of run.translator?.finish() ?? []) this.emit(run, part)
      const info = turn?.error?.codexErrorInfo
      if (info === "unauthorized") this.options.unauthorized?.(run.profile)
      if (error || turn?.status === "failed") {
        const message = turn?.error?.message ?? (error instanceof Error ? error.message : "Codex turn failed")
        this.emit(run, { type: "error", error: new Error(redactSecrets(message)) })
      }
      this.emit(run, {
        type: "finish", usage: usageFor(run.usage, run.outputTokens, run.reasoningTokens),
        finishReason: { unified: info === "contextWindowExceeded" ? "length" : error || turn?.status === "failed" ? "error" : "stop", raw: turn?.status },
      })
    }
    try {
      if (run.sessionId && run.stored && turn?.id && handle) {
        await this.threads.set(run.profile.id, run.sessionId, {
          threadId: run.stored.threadId, lastTurnId: turn.id, lastUserMessageId: run.userMessageId,
        })
        if (!run.stored.lastTurnId && run.title && turn.status === "completed" && !handle.client.closed) {
          await handle.client.request("thread/name/set", { threadId: handle.threadId, name: run.title }, { timeoutMs: 5_000 })
        }
      }
    } catch (error) {
      this.options.onBackgroundError?.(error)
    } finally {
      if (handle && !handle.client.closed) {
        if (handle.ephemeral) await this.unsubscribeThread(handle)
        else if (this.handles.get(run.key) === handle) {
          handle.idle = setTimeout(() => {
            if (this.active.has(run.key) || this.handles.get(run.key) !== handle) return
            this.handles.delete(run.key)
            void this.unsubscribeThread(handle)
          }, THREAD_IDLE_MS)
          handle.idle.unref?.()
        }
      }
      if (this.active.get(run.key) === run) this.active.delete(run.key)
      run.lease?.release()
      if (!run.cancelled) run.controller.close()
      run.done.resolve()
    }
  }

  private unsubscribeThread(handle: Handle) {
    return handle.client.request("thread/unsubscribe", { threadId: handle.threadId }, { timeoutMs: 5_000 }).catch(() => {})
  }

  private async steerRun(run: Run, input: UserInput[], id?: string, caller?: Run, signal?: AbortSignal): Promise<boolean> {
    const sent = id ? run.steered.get(id) : undefined
    if (sent) return sent
    const send = async () => {
      if (!await run.started.promise || run.finishing || run.interrupted || caller?.interrupted || signal?.aborted || !run.handle || !run.turnId) return false
      const { client, threadId } = run.handle
      try {
        await client.request("turn/steer", { threadId, expectedTurnId: run.turnId, input, ...(id ? { clientUserMessageId: id } : {}) })
      } catch (error) {
        if (steerFallback(error)) return false
        throw error
      }
      if (id) {
        let delivered = this.steeredMessages.get(run.key)
        if (!delivered) this.steeredMessages.set(run.key, delivered = new Set())
        delivered.add(id)
        if (delivered.size > 64) delivered.delete(delivered.keys().next().value!)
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
    return run && run.userMessageId !== id && text.trim() ? this.steerRun(run, [textInput(text)], id, undefined, signal) : Promise.resolve(false)
  }

  private interrupt(run: Run) {
    if (run.interrupted || run.finishing) return
    run.interrupted = true
    for (const id of run.approvals.keys()) this.withdrawApproval(run, id, true)
    if (run.turnId) this.sendInterrupt(run)
  }

  private sendInterrupt(run: Run) {
    if (!run.handle || !run.turnId || run.interruptTimer) return
    const { client, threadId } = run.handle
    run.interruptTimer = setTimeout(() => {
      if (!run.finishing) void this.servers.stop(run.profile.id).catch(this.options.onBackgroundError ?? (() => {}))
    }, INTERRUPT_TIMEOUT_MS)
    run.interruptTimer.unref?.()
    void client.request("turn/interrupt", { threadId, turnId: run.turnId }).catch(() => {})
  }

  interruptSession(sessionId: string) {
    for (const run of this.active.values()) if (run.sessionId === sessionId) this.interrupt(run)
  }

  async settleProfile(profileId: string): Promise<void> {
    const runs = [...this.active.values()].filter((run) => run.profile.id === profileId)
    for (const run of runs) this.interrupt(run)
    await Promise.all(runs.map((run) => run.done.promise))
  }

  async forget(profileId: string, sessionId: string) {
    const key = this.key(profileId, sessionId)
    const run = this.active.get(key)
    if (run) {
      this.interrupt(run)
      await run.done.promise
    }
    const handle = this.handles.get(key)
    if (handle) {
      clearTimeout(handle.idle)
      this.handles.delete(key)
      await this.unsubscribeThread(handle)
    }
    this.steeredMessages.delete(key)
    if (!await this.threads.get(profileId, sessionId)) return
    await this.threads.claim(profileId, sessionId, () => this.threads.set(profileId, sessionId, undefined))
  }

  async dispose() {
    this.disposed = true
    for (const handle of this.handles.values()) clearTimeout(handle.idle)
    this.handles.clear()
    for (const run of this.active.values()) this.interrupt(run)
    await this.servers.dispose()
    await Promise.all([...this.active.values()].map((run) => run.done.promise))
    this.unsubscribe()
  }
}

export function chatTitle(text: string): string {
  return text.trim().split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 80) || "Codex chat"
}

export function compactionDigest(messages: readonly string[]): string {
  const recent = messages.filter((message) => message.trim()).slice(-8).map((text) => text.trim().slice(0, 1_000))
  return ["## Recent conversation", ...recent, "## Context", "Codex retains the full conversation in its thread."].join("\n\n")
}
