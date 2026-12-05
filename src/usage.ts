import { stat } from "node:fs/promises"
import { redactSecrets } from "./debug-stream.js"
import type { RateLimitSnapshot, RateLimitWindow } from "./protocol.js"
import type { ProfileInfo } from "./registry.js"
import type { ServerManager } from "./server-manager.js"

const READ_TTL_MS = 60_000

export interface UsageWindow {
  readonly usedPercent: number
  readonly windowMinutes: number | null
  /** Unix seconds. */
  readonly resetsAt: number | null
}

export interface UsageSummary {
  readonly profileId: string
  /** Epoch ms of the snapshot; 0 when nothing is known yet. */
  readonly fetchedAt: number
  /** The 5-hour window. */
  readonly primary: UsageWindow | null
  /** The weekly window. */
  readonly secondary: UsageWindow | null
  readonly planType: string | null
  readonly credits: { readonly hasCredits: boolean; readonly unlimited: boolean; readonly balance: string | null } | null
  /** Free rate-limit resets on the account: shown only, never consumed by the plugin. */
  readonly resetCredits: number
  readonly limitReached: string | null
  readonly error: string | null
}

function windowOf(raw: RateLimitWindow | null | undefined): UsageWindow | null {
  if (!raw || typeof raw.usedPercent !== "number") return null
  return { usedPercent: raw.usedPercent, windowMinutes: raw.windowDurationMins ?? null, resetsAt: raw.resetsAt ?? null }
}

export function summarize(profileId: string, snapshot: RateLimitSnapshot | undefined, resetCredits: number, at: number, error: string | null = null): UsageSummary {
  return {
    profileId,
    fetchedAt: snapshot ? at : 0,
    primary: windowOf(snapshot?.primary),
    secondary: windowOf(snapshot?.secondary),
    planType: snapshot?.planType ?? null,
    credits: snapshot?.credits ?? null,
    resetCredits,
    limitReached: snapshot?.rateLimitReachedType ?? null,
    error,
  }
}

interface Entry {
  snapshot?: RateLimitSnapshot
  resetCredits: number
  at: number
  inflight?: Promise<UsageSummary>
  error?: string
}

/**
 * Account rate limits per profile. Codex pushes `account/rateLimits/updated` after every model
 * request, so most updates cost nothing; `account/rateLimits/read` runs only when the popover
 * asks and the snapshot is older than a minute (or on Refresh).
 */
export class UsageTracker {
  private readonly entries = new Map<string, Entry>()
  private readonly unsubscribe: () => void

  constructor(private readonly servers: ServerManager, private readonly onChange?: (summary: UsageSummary) => void) {
    this.unsubscribe = servers.subscribe({
      notification: (profile, _client, method, params) => {
        if (method !== "account/rateLimits/updated" || !params?.rateLimits) return
        const entry = this.entry(profile.id)
        entry.snapshot = params.rateLimits
        entry.at = Date.now()
        entry.error = undefined
        this.onChange?.(this.peek(profile.id))
      },
    })
  }

  private entry(id: string): Entry {
    let entry = this.entries.get(id)
    if (!entry) this.entries.set(id, (entry = { resetCredits: 0, at: 0 }))
    return entry
  }

  /** What is known now, without starting anything. */
  peek(profileId: string): UsageSummary {
    const entry = this.entries.get(profileId)
    return summarize(profileId, entry?.snapshot, entry?.resetCredits ?? 0, entry?.at ?? 0, entry?.error ?? null)
  }

  /** Reads limits from the server when stale or forced. A missing home is never created. */
  async get(profile: ProfileInfo, force = false): Promise<UsageSummary> {
    const entry = this.entry(profile.id)
    if (!force && entry.snapshot && Date.now() - entry.at < READ_TTL_MS) return this.peek(profile.id)
    if (entry.inflight) return entry.inflight
    // forget() during the read (sign-out, account switch) orphans this entry: its result belongs
    // to the previous account, so it is neither stored nor announced.
    const current = () => this.entries.get(profile.id) === entry
    const run = (async () => {
      const exists = await stat(profile.codexHome).then((s) => s.isDirectory(), () => false)
      if (!exists || !current()) return this.peek(profile.id)
      const lease = await this.servers.acquire(profile)
      try {
        const result = await lease.client.request("account/rateLimits/read")
        if (!current()) return this.peek(profile.id)
        const snapshot: RateLimitSnapshot | undefined = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits
        entry.snapshot = snapshot
        entry.resetCredits = Number(result?.rateLimitResetCredits?.availableCount) || 0
        entry.at = Date.now()
        entry.error = undefined
      } catch (error) {
        if (!current()) return this.peek(profile.id)
        entry.error = redactSecrets((error as Error).message)
      } finally {
        lease.release()
      }
      const summary = this.peek(profile.id)
      this.onChange?.(summary)
      return summary
    })()
    entry.inflight = run
    try {
      return await run
    } catch (error) {
      if (current()) entry.error = redactSecrets((error as Error).message)
      return this.peek(profile.id)
    } finally {
      entry.inflight = undefined
    }
  }

  forget(profileId: string): void {
    this.entries.delete(profileId)
  }

  dispose(): void {
    this.unsubscribe()
    this.entries.clear()
  }
}
