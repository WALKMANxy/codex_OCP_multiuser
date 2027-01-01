import { createHash } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { isBlankFileText, resolvePluginDataDir, withFileLock, writePrivateJson, type ResolveProfilesOptions } from "./registry.js"

export interface StoredThread {
  threadId: string
  lastTurnId?: string
  /** The thread got the chat's title (`thread/name/set`). Absent in older entries: see {@link threadNamed}. */
  named?: boolean
  lastUserMessageId?: string
  lastCoveredUserMessageId?: string
  /** Recently accepted input IDs, retained if the chat has no real reply to use as a boundary. */
  sentMessageIds?: string[]
  steeredMessageIds?: string[]
  handoffCheckpoint?: string
  /** The OpenCode checkpoint (its compaction message ID) Codex was last asked to compact this thread for. */
  compactionAttemptedFor?: string
  /** The OpenCode checkpoint (a hash of its summary) Codex compacted the thread by itself after. */
  compactedCheckpoint?: string
  /** Its message ID: another checkpoint can have the same summary. Absent in older entries. */
  compactedCheckpointId?: string
  codeMode?: boolean
  toolNames?: Record<string, string>
  /** Commands the plugin's stop ended (see CodexBridge.dispose): the chat's next reply says so once. */
  stoppedNotice?: string
}

export async function readPrivateJson(path: string): Promise<unknown> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Plugin data must be a regular file")
    const text = await readFile(path, "utf8")
    // Blank after a crash: as if missing, so it is written afresh instead of failing every turn.
    return isBlankFileText(text) ? undefined : JSON.parse(text)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** Entries written before `named` existed were named on their first completed turn. */
export function threadNamed(entry: StoredThread): boolean {
  return entry.named ?? !!entry.lastUserMessageId
}

function storedThread(value: unknown): value is StoredThread {
  const entry = value as StoredThread | undefined
  return !!entry && typeof entry.threadId === "string" && entry.threadId.length > 0
}

export class ThreadStore {
  constructor(private readonly paths: ResolveProfilesOptions) {}

  async claim<T>(profileId: string, sessionId: string, action: () => Promise<T>): Promise<T> {
    const directory = await resolvePluginDataDir(this.paths, profileId)
    const key = createHash("sha256").update(sessionId).digest("hex")
    return withFileLock(join(directory, `session-${key}`), action)
  }

  private async path(profileId: string): Promise<string> {
    return join(await resolvePluginDataDir(this.paths, profileId), "sessions.json")
  }

  private async read(path: string): Promise<Map<string, StoredThread>> {
    const value = await readPrivateJson(path)
    if (value === undefined) return new Map()
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Codex chat map")
    return new Map(Object.entries(value).filter((entry): entry is [string, StoredThread] => storedThread(entry[1])))
  }

  async get(profileId: string, sessionId: string): Promise<StoredThread | undefined> {
    return (await this.read(await this.path(profileId))).get(sessionId)
  }

  async set(profileId: string, sessionId: string, entry: StoredThread | undefined): Promise<void> {
    const path = await this.path(profileId)
    await withFileLock(path, async () => {
      const current = await this.read(path)
      if (!entry && !current.has(sessionId)) return
      if (entry) current.set(sessionId, entry)
      else current.delete(sessionId)
      await writePrivateJson(path, Object.fromEntries(current))
    })
  }
}
