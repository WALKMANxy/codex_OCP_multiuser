import { AppServerClient, type AppServerClientOptions } from "./app-server-client.js"
import { resolveCodexBinary } from "./codex-binary.js"
import type { RequestId } from "./protocol.js"
import type { ProfileInfo } from "./registry.js"

const IDLE_MS = 10 * 60_000
const CRASH_WINDOW_MS = 60_000
const CRASH_LIMIT = 3

export interface ServerLease {
  readonly client: AppServerClient
  release(): void
}

interface ServerEntry {
  client: AppServerClient
  ready: Promise<unknown>
  users: number
  closing?: Promise<void>
  idle?: ReturnType<typeof setTimeout>
}

type Listener = {
  notification?(profile: ProfileInfo, client: AppServerClient, method: string, params: any): void
  request?(profile: ProfileInfo, client: AppServerClient, id: RequestId, method: string, params: any): boolean
  exit?(profile: ProfileInfo, client: AppServerClient): void
}

export interface ServerManagerOptions {
  cwd: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  codexPath?: string
  idleMs?: number
  createClient?: (options: AppServerClientOptions) => AppServerClient
}

export class ServerManager {
  private readonly entries = new Map<string, ServerEntry>()
  private readonly crashes = new Map<string, number[]>()
  private readonly listeners = new Set<Listener>()
  private disposed = false

  constructor(private readonly options: ServerManagerOptions) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async acquire(profile: ProfileInfo): Promise<ServerLease> {
    if (this.disposed) throw new Error("Codex server manager has stopped")
    let entry = this.entries.get(profile.id)
    if (entry?.closing) {
      await entry.closing
      return this.acquire(profile)
    }
    if (entry?.client.closed) {
      await this.stop(profile.id)
      return this.acquire(profile)
    }
    if (!entry) {
      const recent = (this.crashes.get(profile.id) ?? []).filter((time) => Date.now() - time < CRASH_WINDOW_MS)
      this.crashes.set(profile.id, recent)
      if (recent.length >= CRASH_LIMIT) throw new Error("Codex app-server repeatedly exited; try again in a minute")
      entry = this.start(profile)
    }
    const active = entry
    const release = this.use(profile.id, active)
    try {
      await active.ready
      if (active.closing || active.client.closed) throw new Error("Codex app-server has stopped")
      return { client: active.client, release }
    } catch (error) {
      release()
      throw error
    }
  }

  /**
   * One more lease on a profile's running server, only while it is still `client` (no new server
   * is started): it keeps the server from its idle stop, e.g. while background commands run.
   */
  hold(profileId: string, client: AppServerClient): ServerLease | undefined {
    const entry = this.entries.get(profileId)
    if (this.disposed || !entry || entry.client !== client || entry.closing || client.closed) return undefined
    return { client, release: this.use(profileId, entry) }
  }

  /** Counts a user of a server; the returned release starts its idle stop once nobody uses it. */
  private use(profileId: string, active: ServerEntry): () => void {
    clearTimeout(active.idle)
    active.users++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--active.users === 0 && !active.closing && this.entries.get(profileId) === active) {
        active.idle = setTimeout(() => {
          if (active.users === 0) void this.stop(profileId)
        }, this.options.idleMs ?? IDLE_MS)
        active.idle.unref?.()
      }
    }
  }

  setCodexPath(path: string | undefined) {
    this.options.codexPath = path
  }

  private start(profile: ProfileInfo): ServerEntry {
    const config: AppServerClientOptions = {
      binary: resolveCodexBinary(this.options),
      cwd: this.options.cwd,
      codexHome: profile.codexHome,
      env: this.options.env,
      clientInfo: { name: "opencode_codex_multiuser", title: "OpenCode Codex Multiuser", version: "0.1.0" },
      onNotification: (method, params) => {
        for (const listener of this.listeners) listener.notification?.(profile, client, method, params)
      },
      onServerRequest: (id, method, params) => {
        for (const listener of this.listeners) {
          if (listener.request?.(profile, client, id, method, params)) return
        }
        client.respondError(id, -32601, `Unsupported client method ${method}`)
      },
      onExit: () => {
        clearTimeout(entry.idle)
        if (this.entries.get(profile.id) === entry && !entry.closing) {
          this.entries.delete(profile.id)
          this.crashes.set(profile.id, [...(this.crashes.get(profile.id) ?? []), Date.now()])
        }
        for (const listener of this.listeners) listener.exit?.(profile, client)
      },
    }
    const client = this.options.createClient?.(config) ?? new AppServerClient(config)
    const entry: ServerEntry = { client, ready: Promise.resolve(), users: 0 }
    this.entries.set(profile.id, entry)
    entry.ready = client.start().catch(async (error) => {
      if (this.entries.get(profile.id) === entry) await this.stop(profile.id)
      throw error
    })
    return entry
  }

  async stop(profileId: string): Promise<void> {
    const entry = this.entries.get(profileId)
    if (!entry) return
    clearTimeout(entry.idle)
    entry.closing ??= entry.client.dispose().finally(() => {
      if (this.entries.get(profileId) === entry) this.entries.delete(profileId)
    })
    await entry.closing
  }

  /** Stops this profile's server only if it is still `client` and nothing holds a lease on it. */
  async stopIfUnused(profileId: string, client: AppServerClient): Promise<boolean> {
    const entry = this.entries.get(profileId)
    if (!entry || entry.client !== client || entry.users > 0) return false
    await this.stop(profileId)
    return true
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)))
    this.listeners.clear()
  }
}
