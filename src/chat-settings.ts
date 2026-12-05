import { join } from "node:path"
import { resolvePluginDataDir, withFileLock, writePrivateJson, type ResolveProfilesOptions } from "./registry.js"
import { readPrivateJson } from "./thread-store.js"

export class ChatSettings {
  constructor(private readonly paths: ResolveProfilesOptions) {}

  private async path(profileId: string): Promise<string> {
    return join(await resolvePluginDataDir(this.paths, profileId), "chat-settings.json")
  }

  private async read(path: string) {
    const raw = await readPrivateJson(path)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Map<string, boolean>()
    return new Map(Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"))
  }

  async fast(profileId: string, sessionId: string, fallback: boolean, lockDefault = false): Promise<boolean> {
    const path = await this.path(profileId)
    const existing = (await this.read(path)).get(sessionId)
    if (existing !== undefined || !lockDefault) return existing ?? fallback
    return this.update(path, sessionId, (value) => value ?? fallback).then((value) => value ?? fallback)
  }

  async setFast(profileId: string, sessionId: string, fast: boolean | undefined): Promise<void> {
    const path = await this.path(profileId)
    if (fast === undefined && !(await this.read(path)).has(sessionId)) return
    await this.update(path, sessionId, () => fast)
  }

  private update(path: string, sessionId: string, update: (existing: boolean | undefined) => boolean | undefined) {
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
