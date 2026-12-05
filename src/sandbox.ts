import type { AppServerClient } from "./app-server-client.js"
import type { AskForApproval, SandboxMode } from "./protocol.js"
import type { ApprovalMode, ProfileInfo } from "./registry.js"
import type { ServerManager } from "./server-manager.js"

export type SandboxReadiness = "ready" | "notConfigured" | "updateRequired" | "unknown"
type SetupMode = "elevated" | "unelevated"
const CACHE_MS = 60_000
const SETUP_TIMEOUT_MS = 5 * 60_000

/**
 * `sandboxReady: false` (Windows sandbox not set up): Codex does not enforce read-only then (a
 * write under a read-only policy succeeds), so every command not known to be safe must be
 * approved: `untrusted` instead of `on-request`.
 */
export function modePolicy(mode: ApprovalMode, sandboxReady = true): { sandbox: SandboxMode; approvalPolicy: AskForApproval } {
  if (mode === "full-access") return { sandbox: "danger-full-access", approvalPolicy: "never" }
  return { sandbox: mode === "auto" ? "workspace-write" : "read-only", approvalPolicy: sandboxReady ? "on-request" : "untrusted" }
}

export function turnSandbox(mode: ApprovalMode) {
  if (mode === "full-access") return { type: "dangerFullAccess" }
  if (mode !== "auto") return { type: "readOnly", networkAccess: false }
  return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
}

export class WindowsSandbox {
  private readonly reads = new WeakMap<AppServerClient, { expires: number; status: Promise<SandboxReadiness> }>()
  private readonly setups = new Map<string, Promise<boolean>>()

  constructor(private readonly servers: ServerManager, private readonly platform: NodeJS.Platform = process.platform) {}

  async readiness(profile: ProfileInfo, force = false): Promise<SandboxReadiness> {
    if (this.platform !== "win32") return "ready"
    const lease = await this.servers.acquire(profile)
    try {
      const { client } = lease
      const current = this.reads.get(client)
      if (!force && current && current.expires > Date.now()) return await current.status
      const status = client.request<{ status: SandboxReadiness }>("windowsSandbox/readiness", {}, { timeoutMs: 5_000 })
        .then((result) => {
          const value = result?.status
          return value === "ready" || value === "notConfigured" || value === "updateRequired" ? value : "unknown"
        }, () => "unknown" as const)
      this.reads.set(client, { expires: Date.now() + CACHE_MS, status })
      return await status
    } finally {
      lease.release()
    }
  }

  setup(profile: ProfileInfo, mode: SetupMode, cwd: string): Promise<boolean> {
    if (this.platform !== "win32") return Promise.resolve(false)
    const existing = this.setups.get(profile.id)
    if (existing) return existing
    const running = this.runSetup(profile, mode, cwd).finally(() => this.setups.delete(profile.id))
    this.setups.set(profile.id, running)
    return running
  }

  private async runSetup(profile: ProfileInfo, mode: SetupMode, cwd: string): Promise<boolean> {
    const lease = await this.servers.acquire(profile)
    const { client } = lease
    let cancel!: () => void
    const completion = new Promise<boolean>((resolve) => {
      cancel = () => resolve(false)
      const unsubscribe = this.servers.subscribe({
        notification: (_, source, method, params) => {
          if (source === client && method === "windowsSandbox/setupCompleted" && params?.mode === mode) finish(params.success === true)
        },
        exit: (_, source) => { if (source === client) finish(false) },
      })
      const timer = setTimeout(() => finish(false), SETUP_TIMEOUT_MS)
      timer.unref?.()
      function finish(success: boolean) {
        clearTimeout(timer)
        unsubscribe()
        resolve(success)
      }
      cancel = () => finish(false)
    })
    try {
      const result = await client.request<{ started: boolean }>("windowsSandbox/setupStart", { mode, cwd })
      return result.started && await completion
    } finally {
      cancel()
      this.reads.delete(client)
      lease.release()
    }
  }
}
