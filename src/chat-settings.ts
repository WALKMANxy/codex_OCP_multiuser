import { join } from "node:path"
import { APPROVAL_MODES, resolvePluginDataDir, withFileLock, writePrivateJson, type ApprovalMode, type ChatDefaults, type ResolveProfilesOptions } from "./registry.js"
import { readPrivateJson } from "./thread-store.js"

type Choices = Pick<ChatDefaults, "fast" | "mode" | "codeMode">
type Stored = Partial<Choices> & { modeOverride?: ApprovalMode }

export class ChatSettings {
  constructor(private readonly paths: ResolveProfilesOptions) {}

  private async path(profileId: string): Promise<string> {
    return join(await resolvePluginDataDir(this.paths, profileId), "chat-settings.json")
  }

  private async read(path: string) {
    const raw = await readPrivateJson(path)
    const entries = new Map<string, Stored>()
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return entries
    for (const [id, value] of Object.entries(raw)) {
      if (typeof value === "boolean") {
        entries.set(id, { fast: value })
      } else if (value && typeof value === "object") {
        const row = value as Stored
        entries.set(id, {
          ...(typeof row.fast === "boolean" ? { fast: row.fast } : {}),
          ...(typeof row.codeMode === "boolean" ? { codeMode: row.codeMode } : {}),
          ...(row.mode && APPROVAL_MODES.includes(row.mode) ? { mode: row.mode } : {}),
          ...(row.modeOverride && APPROVAL_MODES.includes(row.modeOverride) ? { modeOverride: row.modeOverride } : {}),
        })
      }
    }
    return entries
  }

  async get(profileId: string, sessionId: string, defaults: Choices, lockDefaults = false, agent?: string): Promise<Choices> {
    const path = await this.path(profileId)
    let existing = (await this.read(path)).get(sessionId)
    if (lockDefaults && (existing?.fast === undefined || existing.mode === undefined || existing.codeMode === undefined)) {
      existing = await this.update(path, sessionId, (value) => ({ fast: defaults.fast, mode: defaults.mode, codeMode: defaults.codeMode, ...value }))
    }
    return {
      fast: existing?.fast ?? defaults.fast,
      codeMode: existing?.codeMode ?? defaults.codeMode,
      mode: existing?.modeOverride ?? (agent === "plan" ? "plan" : existing?.mode ?? defaults.mode),
    }
  }

  async set(profileId: string, sessionId: string, patch: Stored): Promise<void> {
    const path = await this.path(profileId)
    await this.update(path, sessionId, (existing) => ({ ...existing, ...patch }))
  }

  async forget(profileId: string, sessionId: string): Promise<void> {
    const path = await this.path(profileId)
    if (!(await this.read(path)).has(sessionId)) return
    await this.update(path, sessionId, () => undefined)
  }

  private update(path: string, sessionId: string, update: (existing: Stored | undefined) => Stored | undefined) {
    return withFileLock(path, async () => {
      const settings = await this.read(path)
      const existing = settings.get(sessionId)
      const next = update(existing)
      if (next === existing) return next
      if (next === undefined) settings.delete(sessionId)
      else settings.set(sessionId, next)
      await writePrivateJson(path, Object.fromEntries(settings))
      return next
    })
  }
}
