import { isAbsolute } from "node:path"
import type { AppServerClient } from "./app-server-client.js"
import type { AskForApproval, SandboxMode } from "./protocol.js"
import type { ApprovalMode, ProfileInfo } from "./registry.js"
import type { ServerManager } from "./server-manager.js"

export type SandboxReadiness = "ready" | "notConfigured" | "updateRequired" | "unknown"
type SetupMode = "elevated" | "unelevated"
const CACHE_MS = 60_000
const SETUP_TIMEOUT_MS = 5 * 60_000

/**
 * Ask is `untrusted`: Codex asks before every edit and every command its rules don't allow,
 * whatever the model requests. It pairs with `workspace-write` because an approved command
 * still runs in the sandbox first; under `read-only` an approved write would just fail.
 *
 * `sandboxReady: false` (Windows sandbox not set up): Codex does not enforce read-only then (a
 * write under a read-only policy succeeds), so every mode but Full access is `untrusted`, and
 * Ask and Plan stay `read-only`.
 */
export function modePolicy(mode: ApprovalMode, sandboxReady = true): { sandbox: SandboxMode; approvalPolicy: AskForApproval } {
  if (mode === "full-access") return { sandbox: "danger-full-access", approvalPolicy: "never" }
  if (!sandboxReady) return { sandbox: mode === "auto" ? "workspace-write" : "read-only", approvalPolicy: "untrusted" }
  if (mode === "ask") return { sandbox: "workspace-write", approvalPolicy: "untrusted" }
  return { sandbox: mode === "auto" ? "workspace-write" : "read-only", approvalPolicy: "on-request" }
}

/**
 * The sandbox policy for a mode switch mid-thread. Workspace-write uses the user's own
 * `sandbox_workspace_write` settings (from `config/read`), as `sandbox: "workspace-write"` does
 * at thread start, so a switch never drops their writable roots or network access.
 */
export function turnSandbox(mode: ApprovalMode, sandboxReady = true, workspaceWrite?: unknown) {
  const { sandbox } = modePolicy(mode, sandboxReady)
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" }
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false }
  const settings = workspaceWrite && typeof workspaceWrite === "object" ? workspaceWrite as Record<string, unknown> : {}
  const roots = Array.isArray(settings.writable_roots) ? settings.writable_roots.filter((root): root is string => typeof root === "string" && isAbsolute(root)) : []
  return {
    type: "workspaceWrite", writableRoots: roots, networkAccess: settings.network_access === true,
    excludeTmpdirEnvVar: settings.exclude_tmpdir_env_var === true, excludeSlashTmp: settings.exclude_slash_tmp === true,
  }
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
