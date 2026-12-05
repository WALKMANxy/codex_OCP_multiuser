import type { AppServerClient } from "./app-server-client.js"
import type { GetAccountResponse, LoginAccountResponse } from "./protocol.js"
import type { ProfileInfo } from "./registry.js"
import type { ServerManager } from "./server-manager.js"

const STATUS_TTL_MS = 30_000
const LOGIN_TIMEOUT_MS = 5 * 60_000

export type LoginMethod = { type: "chatgpt" | "chatgptDeviceCode" } | { type: "apiKey"; apiKey: string }
type LoginCompletion = { loginId: string | null; success: boolean }
export type LoginState =
  | { phase: "starting" | "verifying" | "succeeded" | "cancelled" }
  | { phase: "awaiting_browser"; url: string; userCode?: string }
  | { phase: "failed"; message: string }

export interface LoginJob {
  get state(): LoginState
  readonly ready: Promise<LoginState>
  readonly done: Promise<LoginState>
  cancel(): void
}

interface StatusRead {
  expires: number
  promise: Promise<GetAccountResponse>
}

async function readStatus(client: AppServerClient): Promise<GetAccountResponse> {
  const { account, requiresOpenaiAuth } = await client.request<GetAccountResponse>("account/read", { refreshToken: false })
  return {
    account: account?.type === "chatgpt"
      ? { type: "chatgpt", email: account.email, planType: account.planType, workspaceName: account.workspaceName }
      : account ? { type: account.type } : null,
    requiresOpenaiAuth,
  }
}

export class AuthManager {
  private readonly reads = new Map<string, StatusRead>()
  private readonly jobs = new Map<string, LoginJob>()
  private readonly loggingOut = new Set<string>()
  private readonly unsubscribe: () => void

  constructor(
    private readonly servers: ServerManager,
    private readonly changed?: (profile: ProfileInfo) => void,
    private readonly loginTimeoutMs = LOGIN_TIMEOUT_MS,
  ) {
    this.unsubscribe = servers.subscribe({
      notification: (profile, _, method, params) => {
        if (method === "account/updated" && params?.reason !== "workspaceRoutingReady") {
          this.invalidate(profile.id)
          if (!this.jobs.has(profile.id) && !this.loggingOut.has(profile.id)) this.changed?.(profile)
        }
      },
    })
  }

  invalidate(profileId: string): void {
    this.reads.delete(profileId)
  }

  status(profile: ProfileInfo): Promise<GetAccountResponse> {
    const existent = this.reads.get(profile.id)
    if (existent && existent.expires > Date.now()) return existent.promise
    const entry: StatusRead = {
      expires: Infinity,
      promise: (async () => {
        const lease = await this.servers.acquire(profile)
        try {
          return await readStatus(lease.client)
        } finally {
          lease.release()
        }
      })(),
    }
    this.reads.set(profile.id, entry)
    void entry.promise.then(
      () => { entry.expires = Date.now() + STATUS_TTL_MS },
      () => { if (this.reads.get(profile.id) === entry) this.invalidate(profile.id) },
    )
    return entry.promise
  }

  loginJob(profileId: string): LoginJob | undefined {
    return this.jobs.get(profileId)
  }

  login(profile: ProfileInfo, method: LoginMethod): LoginJob {
    if (this.jobs.has(profile.id) || this.loggingOut.has(profile.id)) throw new Error("An account operation is already in progress")
    let state: LoginState = { phase: "starting" }
    let signalReady!: (state: LoginState) => void
    const ready = new Promise<LoginState>((resolve) => { signalReady = resolve })
    const abort = new AbortController()
    const done = this.runLogin(profile, method, abort.signal, (next) => {
      state = next
      signalReady(next)
    }).then((result) => {
      state = result
      signalReady(result)
      this.jobs.delete(profile.id)
      return result
    })
    const job: LoginJob = { get state() { return state }, ready, done, cancel: () => abort.abort() }
    this.jobs.set(profile.id, job)
    return job
  }

  private async runLogin(
    profile: ProfileInfo, method: LoginMethod, signal: AbortSignal, update: (state: LoginState) => void,
  ): Promise<LoginState> {
    const timeout = setTimeout(() => abort.abort(), this.loginTimeoutMs)
    timeout.unref?.()
    const abort = new AbortController()
    const stop = AbortSignal.any([signal, abort.signal])
    let release: (() => void) | undefined
    let unsubscribe: (() => void) | undefined
    try {
      const lease = await this.servers.acquire(profile)
      release = lease.release
      stop.throwIfAborted()
      const { client } = lease
      let loginId: string | undefined
      const early: LoginCompletion[] = []
      let settle!: (result: LoginCompletion | "abort" | "exit") => void
      const completed = new Promise<LoginCompletion | "abort" | "exit">((resolve) => { settle = resolve })
      stop.addEventListener("abort", () => settle("abort"), { once: true })
      unsubscribe = this.servers.subscribe({
        notification: (_, source, name, params: LoginCompletion) => {
          if (source !== client || name !== "account/login/completed" || !params) return
          if (loginId === undefined) early.push(params)
          else if (params.loginId === loginId) settle(params)
        },
        exit: (_, source) => { if (source === client) settle("exit") },
      })
      const response = await client.request<LoginAccountResponse>("account/login/start", method, { timeoutMs: 30_000 })
      if (response.type !== method.type) throw new Error("Unrecognized sign-in response")
      if (response.type !== "apiKey") {
        loginId = response.loginId
        const pending = early.find((event) => event.loginId === loginId)
        if (pending) settle(pending)
        if (!stop.aborted) {
          update(response.type === "chatgpt"
            ? { phase: "awaiting_browser", url: response.authUrl }
            : { phase: "awaiting_browser", url: response.verificationUrl, userCode: response.userCode })
        }
        const result = await completed
        if (result === "abort" || stop.aborted) {
          await client.request("account/login/cancel", { loginId }, { timeoutMs: 5_000 }).catch(() => {})
          stop.throwIfAborted()
        }
        if (typeof result === "string" || !result.success) throw new Error("Sign-in did not complete")
      }
      stop.throwIfAborted()
      update({ phase: "verifying" })
      this.invalidate(profile.id)
      if (!(await this.status(profile)).account) throw new Error("No signed-in account was returned")
      this.changed?.(profile)
      return { phase: "succeeded" }
    } catch {
      if (signal.aborted) return { phase: "cancelled" }
      return { phase: "failed", message: abort.signal.aborted ? "Codex sign-in timed out" : "Codex sign-in failed" }
    } finally {
      clearTimeout(timeout)
      unsubscribe?.()
      release?.()
    }
  }

  async logout(profile: ProfileInfo): Promise<void> {
    if (this.jobs.has(profile.id) || this.loggingOut.has(profile.id)) throw new Error("An account operation is already in progress")
    this.loggingOut.add(profile.id)
    try {
      const lease = await this.servers.acquire(profile)
      try {
        await lease.client.request("account/logout")
        this.invalidate(profile.id)
        this.changed?.(profile)
      } finally {
        lease.release()
      }
    } finally {
      this.loggingOut.delete(profile.id)
    }
  }

  async dispose(): Promise<void> {
    this.unsubscribe()
    const jobs = [...this.jobs.values()]
    for (const job of jobs) job.cancel()
    await Promise.all(jobs.map((job) => job.done))
    this.reads.clear()
  }
}
