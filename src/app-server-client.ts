import * as childProcess from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { buildCodexSpawnEnv, CodexNotFoundError, spawnCodex, type ResolvedCodexBinary } from "./codex-binary.js"
import { withSandboxShell } from "./windows-shell.js"
import { redactSecrets, type StreamDebugLog } from "./debug-stream.js"
import {
  ALLOWED_CLIENT_METHODS,
  OPT_OUT_NOTIFICATIONS,
  type IncomingMessage,
  type InitializeResponse,
  type RequestId,
} from "./protocol.js"

/** Oldest codex-cli whose experimental API (dynamic tools, steer, collaboration modes) we rely on. */
export const MIN_CODEX_VERSION = "0.174.0"
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const INITIALIZE_TIMEOUT_MS = 30_000
const MAX_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024
const MAX_STDERR_LINES = 200
const DISPOSE_GRACE_MS = 1_500

export class AppServerError extends Error {
  readonly code: number | undefined
  readonly data: unknown
  constructor(message: string, code?: number, data?: unknown) {
    super(message)
    this.name = "AppServerError"
    this.code = code
    this.data = data
  }
}

export { CodexNotFoundError }

export interface ClientInfo {
  readonly name: string
  readonly title: string
  readonly version: string
}

export interface AppServerExitInfo {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderrTail: string
}

export interface AppServerClientOptions {
  readonly binary: ResolvedCodexBinary
  readonly codexHome: string
  readonly cwd: string
  readonly clientInfo: ClientInfo
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly spawnFn?: typeof childProcess.spawn
  readonly execFileFn?: typeof childProcess.execFile
  /** File probe for picking the sandbox shell on Windows (tests). */
  readonly fileExists?: (path: string) => boolean
  readonly onNotification?: (method: string, params: any) => void
  /** A request from the server. The handler must answer with respond()/respondError(). */
  readonly onServerRequest?: (id: RequestId, method: string, params: any) => void
  readonly onExit?: (info: AppServerExitInfo) => void
  readonly debugLog?: StreamDebugLog | null
  /** Skip the version gate (tests with a fake server). */
  readonly skipVersionCheck?: boolean
}

interface Pending {
  readonly method: string
  readonly resolve: (value: any) => void
  readonly reject: (err: Error) => void
  readonly timer?: ReturnType<typeof setTimeout>
  readonly cleanup?: () => void
}

/** "0.174.0" from "originator/0.174.0 (Windows ...)". */
export function parseCodexVersion(userAgent: string): string | null {
  const match = /\/(\d+\.\d+\.\d+)/.exec(userAgent)
  return match ? match[1] : null
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number)
  const pb = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string) => {
    const r = resolve(p.replace(/^\\\\\?\\/, "")).replace(/[\\/]+$/, "")
    return platform === "win32" || platform === "darwin" ? r.toLowerCase() : r
  }
  return norm(a) === norm(b)
}

/**
 * One `codex app-server` process over stdio: newline-delimited JSON-RPC (no `jsonrpc` field),
 * request/response matching, notifications and server-to-client requests. Only methods in
 * {@link ALLOWED_CLIENT_METHODS} can be sent. Never attaches to the Codex daemon.
 */
export class AppServerClient {
  private proc: ChildProcess | undefined
  private nextId = 1
  private readonly pending = new Map<RequestId, Pending>()
  private stdoutBuffer = ""
  private readonly stderrLines: string[] = []
  private stderrPartial = ""
  private exited = false
  private stdinBroken = false
  private exitNotified = false
  private initResult: InitializeResponse | undefined

  constructor(private readonly options: AppServerClientOptions) {}

  get closed(): boolean {
    return this.exited || this.stdinBroken
  }

  get pid(): number | undefined {
    return this.proc?.pid
  }

  get initializeResult(): InitializeResponse | undefined {
    return this.initResult
  }

  stderrTail(): string {
    return redactSecrets(this.stderrLines.slice(-20).join("\n"))
  }

  /** Spawns the server, runs the handshake and checks the home and version. */
  async start(): Promise<InitializeResponse> {
    if (this.proc) throw new Error("app-server already started")
    const args = ["app-server", "--listen", "stdio://", "--disable", "daemon_auto_start"]
    let proc: ChildProcess
    try {
      proc = spawnCodex(
        this.options.binary,
        args,
        {
          cwd: this.options.cwd,
          env: withSandboxShell(buildCodexSpawnEnv(this.options.codexHome, this.options.env ?? process.env), {
            platform: this.options.platform,
            exists: this.options.fileExists,
          }),
          stdio: ["pipe", "pipe", "pipe"],
          detached: (this.options.platform ?? process.platform) !== "win32",
        },
        this.options.spawnFn,
        this.options.platform,
      )
    } catch (err) {
      this.exited = true
      if (err instanceof CodexNotFoundError) throw err
      throw new CodexNotFoundError(`Could not start the Codex CLI: ${(err as Error).message}`)
    }
    this.proc = proc
    this.options.debugLog?.spawn(args)
    const spawnFailed = new Promise<never>((_, reject) => {
      proc.once("error", (err: NodeJS.ErrnoException) => {
        const wrapped =
          err.code === "ENOENT"
            ? new CodexNotFoundError("The Codex CLI was not found. Install it or set codexPath in the plugin options.")
            : new AppServerError(`Codex app-server failed to start: ${err.message}`)
        this.handleExit(null, null, wrapped)
        reject(wrapped)
      })
    })
    spawnFailed.catch(() => {})

    const outDecoder = new StringDecoder("utf8")
    proc.stdout?.on("data", (chunk: Buffer) => this.onStdout(outDecoder.write(chunk)))
    proc.stdout?.on("error", () => {})
    const errDecoder = new StringDecoder("utf8")
    proc.stderr?.on("data", (chunk: Buffer) => this.onStderr(errDecoder.write(chunk)))
    proc.stderr?.on("error", () => {})
    proc.stdin?.on("error", () => {
      this.stdinBroken = true
      this.failAll(new AppServerError("Codex app-server input pipe closed"))
    })
    proc.on("exit", (code, signal) => this.handleExit(code, signal))
    proc.on("close", (code, signal) => this.handleExit(code, signal))

    // A missing binary fails asynchronously: wait for the process to exist before writing.
    await Promise.race([new Promise<void>((r) => proc.once("spawn", () => r())), spawnFailed])

    const init = (await Promise.race([
      this.request<InitializeResponse>(
        "initialize",
        {
          clientInfo: this.options.clientInfo,
          capabilities: {
            experimentalApi: true,
            requestAttestation: false,
            optOutNotificationMethods: OPT_OUT_NOTIFICATIONS,
          },
        },
        { timeoutMs: INITIALIZE_TIMEOUT_MS },
      ),
      spawnFailed,
    ])) as InitializeResponse
    const sameHome = init?.codexHome && (samePath(init.codexHome, this.options.codexHome, this.options.platform) ||
      await Promise.all([realpath(init.codexHome), realpath(this.options.codexHome)])
        .then(([actual, expected]) => samePath(actual, expected, this.options.platform), () => false))
    if (!sameHome) {
      await this.dispose()
      throw new AppServerError(
        "Codex started with a different home folder than this profile's; refusing to continue so accounts never mix.",
      )
    }
    if (!this.options.skipVersionCheck) {
      const version = parseCodexVersion(init.userAgent ?? "")
      if (!version || compareVersions(version, MIN_CODEX_VERSION) < 0) {
        await this.dispose()
        throw new AppServerError(version
          ? `Codex CLI ${version} is too old; this plugin needs ${MIN_CODEX_VERSION} or newer (run \`codex update\`).`
          : `Codex CLI did not report a version; this plugin needs ${MIN_CODEX_VERSION} or newer.`)
      }
    }
    this.notify("initialized")
    this.initResult = init
    return init
  }

  request<T = any>(method: string, params?: unknown, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (!ALLOWED_CLIENT_METHODS.has(method)) {
      return Promise.reject(new AppServerError(`Method ${method} is not allowed by the plugin`))
    }
    if (this.closed || !this.proc) return Promise.reject(new AppServerError("Codex app-server is not running"))
    if (opts.signal?.aborted) return Promise.reject(new AppServerError("Request aborted"))
    const id = this.nextId++
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.settle(id)?.reject(new AppServerError(`Codex app-server did not answer ${method} in time`))
            }, timeoutMs)
          : undefined
      timer?.unref?.()
      let cleanup: (() => void) | undefined
      if (opts.signal) {
        const onAbort = () => this.settle(id)?.reject(new AppServerError("Request aborted"))
        opts.signal.addEventListener("abort", onAbort, { once: true })
        cleanup = () => opts.signal?.removeEventListener("abort", onAbort)
      }
      this.pending.set(id, { method, resolve: resolvePromise, reject: rejectPromise, timer, cleanup })
      this.write({ id, method, params: params ?? {} }, (err) => {
        if (err) this.settle(id)?.reject(new AppServerError(`Could not write to Codex app-server: ${err.message}`))
      })
    })
  }

  notify(method: string, params?: unknown): void {
    if (method !== "initialized") throw new AppServerError(`Notification ${method} is not allowed by the plugin`)
    this.write(params === undefined ? { method } : { method, params })
  }

  respond(id: RequestId, result: unknown): void {
    this.write({ id, result })
  }

  respondError(id: RequestId, code: number, message: string): void {
    this.write({ id, error: { code, message } })
  }

  /** Ends input, waits briefly, then kills the process tree. */
  async dispose(): Promise<void> {
    const proc = this.proc
    if (!proc) return
    this.failAll(new AppServerError("Codex app-server was stopped"))
    if (this.exited) return
    try {
      proc.stdin?.end()
    } catch {}
    const exited = new Promise<void>((r) => {
      if (this.exited) return r()
      proc.once("exit", () => r())
      proc.once("close", () => r())
    })
    let handle: ReturnType<typeof setTimeout> | undefined
    const timer = new Promise<"timeout">((r) => {
      handle = setTimeout(() => r("timeout"), DISPOSE_GRACE_MS)
      handle.unref?.()
    })
    try {
      if ((await Promise.race([exited, timer])) === "timeout") {
        this.killTree()
        await exited
      }
    } finally {
      clearTimeout(handle)
    }
  }

  /** Immediate stop (plugin unload). */
  kill(): void {
    this.failAll(new AppServerError("Codex app-server was stopped"))
    if (!this.exited) this.killTree()
  }

  private killTree(): void {
    const proc = this.proc
    if (!proc?.pid) return
    const platform = this.options.platform ?? process.platform
    try {
      if (platform === "win32") {
        ;(this.options.execFileFn ?? childProcess.execFile)(
          "taskkill",
          ["/PID", String(proc.pid), "/T", "/F"],
          { windowsHide: true },
          (error) => { if (error && !this.exited) proc.kill() },
        )
      } else {
        try {
          process.kill(-proc.pid, "SIGKILL")
        } catch {
          proc.kill("SIGKILL")
        }
      }
    } catch {}
  }

  private write(payload: { method?: string; [key: string]: unknown }, done?: (err?: Error | null) => void): void {
    const proc = this.proc
    const stdin = proc?.stdin
    if (this.closed || !stdin || stdin.destroyed || !stdin.writable) {
      done?.(new Error("pipe is closed"))
      return
    }
    const line = JSON.stringify(payload)
    if (!payload.method?.startsWith("account/") && !("result" in payload)) this.options.debugLog?.sent(line)
    try {
      stdin.write(`${line}\n`, (err) => done?.(err ?? null))
    } catch (err) {
      done?.(err as Error)
    }
  }

  private settle(id: RequestId): Pending | undefined {
    const entry = this.pending.get(id)
    if (!entry) return undefined
    this.pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    entry.cleanup?.()
    return entry
  }

  private failAll(err: Error): void {
    for (const id of [...this.pending.keys()]) this.settle(id)?.reject(err)
  }

  private onStdout(text: string): void {
    this.stdoutBuffer += text
    if (this.stdoutBuffer.length > MAX_STDOUT_BUFFER_CHARS) {
      this.stdoutBuffer = ""
      this.failAll(new AppServerError("Codex app-server sent an oversized message"))
      this.killTree()
      return
    }
    let index: number
    while ((index = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1)
      if (line) this.onLine(line)
    }
  }

  private onLine(line: string): void {
    let msg: IncomingMessage
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || typeof msg !== "object") return
    const hasId = msg.id !== undefined && msg.id !== null
    if (hasId && !msg.method) {
      const entry = this.settle(msg.id as RequestId)
      if (!entry) return
      // Account data and the user's full config (MCP headers, env) never reach the debug log.
      if (!entry.method.startsWith("account/") && entry.method !== "config/read") this.options.debugLog?.line(line)
      if (msg.error) entry.reject(new AppServerError(msg.error.message || `${entry.method} failed`, msg.error.code, msg.error.data))
      else entry.resolve(msg.result)
      return
    }
    if (!msg.method?.startsWith("account/")) this.options.debugLog?.line(line)
    if (hasId && msg.method) {
      const handler = this.options.onServerRequest
      if (!handler) {
        this.respondError(msg.id as RequestId, -32601, `Unsupported client method ${msg.method}`)
        return
      }
      try {
        handler(msg.id as RequestId, msg.method, msg.params)
      } catch {
        this.respondError(msg.id as RequestId, -32603, "Client failed to handle the request")
      }
      return
    }
    if (msg.method) {
      try {
        this.options.onNotification?.(msg.method, msg.params)
      } catch {}
    }
  }

  private onStderr(text: string): void {
    const parts = (this.stderrPartial + text).split(/\r?\n/)
    this.stderrPartial = parts.pop() ?? ""
    for (const part of parts) {
      if (!part.trim()) continue
      this.stderrLines.push(part)
      if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift()
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, err?: Error): void {
    this.exited = true
    const tail = this.stderrTail()
    this.failAll(err ?? new AppServerError(`Codex app-server exited (code ${code ?? "none"}${signal ? `, ${signal}` : ""})${tail ? `: ${tail}` : ""}`))
    if (this.exitNotified) return
    this.exitNotified = true
    this.options.debugLog?.exit(code)
    try {
      this.options.onExit?.({ code, signal, stderrTail: tail })
    } catch {}
  }
}
