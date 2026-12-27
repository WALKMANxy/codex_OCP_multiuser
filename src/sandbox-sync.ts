import { randomUUID } from "node:crypto"
import { watch, type FSWatcher } from "node:fs"
import { open, readFile, rename, rm, stat, utimes } from "node:fs/promises"
import { join } from "node:path"

/**
 * Codex's elevated Windows sandbox runs commands as two local accounts (CodexSandboxOffline and
 * CodexSandboxOnline) that exist once per machine, but each Codex home keeps its own copy of
 * their passwords in `.sandbox-secrets/sandbox_users.json` (DPAPI for the current user). Every
 * elevated setup gives the accounts new passwords and saves them only in the home that ran it,
 * so with two profiles each setup broke the other's copy: its next command asked for setup
 * again (an administrator prompt), which broke the first one's, and so on.
 *
 * This keeps the file the same in every profile home that has one: the copy written last is the
 * one the accounts have now, and goes to the others. Homes that were never set up are left
 * alone (they get the file from their own first setup, which the others then follow), and so
 * are copies of another setup version.
 */
export const SANDBOX_USERS_FILE = join(".sandbox-secrets", "sandbox_users.json")
const POLL_MS = 5_000
const DEBOUNCE_MS = 300

interface Copy {
  readonly home: string
  readonly text: string
  readonly version: unknown
  readonly mtimeMs: number
  readonly mtime: Date
}

async function readCopy(home: string): Promise<Copy | undefined> {
  const path = join(home, SANDBOX_USERS_FILE)
  try {
    const [info, text] = await Promise.all([stat(path), readFile(path, "utf8")])
    const parsed = JSON.parse(text)
    // Only a complete record: a file Codex is still writing, or one of another shape, is never copied.
    if (!parsed || typeof parsed !== "object" || typeof parsed.offline?.password !== "string" ||
        typeof parsed.online?.password !== "string") return undefined
    return { home, text, version: parsed.version, mtimeMs: info.mtimeMs, mtime: info.mtime }
  } catch {
    return undefined
  }
}

async function writeCopy(home: string, source: Copy): Promise<void> {
  const path = join(home, SANDBOX_USERS_FILE)
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(tmp, "wx", 0o600)
    try {
      await file.writeFile(source.text)
      await file.sync()
    } finally {
      await file.close()
    }
    // Same time as the source: the copy never looks newer than the setup that wrote it.
    await utimes(tmp, source.mtime, source.mtime)
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/** One pass: the homes that got the newest copy. */
export async function syncSandboxUsers(homes: readonly string[]): Promise<string[]> {
  const copies = (await Promise.all([...new Set(homes)].map(readCopy))).filter((copy): copy is Copy => copy !== undefined)
  if (copies.length < 2) return []
  const newest = copies.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a))
  const stale = copies.filter((copy) => copy !== newest && copy.text !== newest.text && copy.version === newest.version)
  const updated: string[] = []
  for (const copy of stale) {
    // Changed again since it was read: that home's own setup ran meanwhile, the next pass decides.
    const current = await readCopy(copy.home)
    if (!current || current.mtimeMs !== copy.mtimeMs || current.text !== copy.text) continue
    try {
      await writeCopy(copy.home, newest)
      updated.push(copy.home)
    } catch {}
  }
  return updated
}

export class SandboxUsersSync {
  private homes: string[] = []
  private watchers: FSWatcher[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private poll: ReturnType<typeof setInterval> | undefined
  private running: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(private readonly options: { platform?: NodeJS.Platform; pollMs?: number; debounceMs?: number; onSynced?: (homes: string[]) => void } = {}) {}

  /** The profile homes to keep in step; only on Windows. */
  setHomes(homes: readonly string[]): void {
    if ((this.options.platform ?? process.platform) !== "win32" || this.disposed) return
    this.homes = [...new Set(homes)]
    for (const watcher of this.watchers) watcher.close()
    this.watchers = []
    for (const home of this.homes) {
      try {
        const watcher = watch(join(home, ".sandbox-secrets"), () => this.schedule())
        watcher.on("error", () => {})
        this.watchers.push(watcher)
      } catch {
        // Not set up yet: the poll notices once it is.
      }
    }
    if (!this.poll) {
      this.poll = setInterval(() => this.schedule(), this.options.pollMs ?? POLL_MS)
      this.poll.unref?.()
    }
    this.schedule(0)
  }

  /** Runs a pass now (after any running one). */
  sync(): Promise<void> {
    const next = this.running.then(async () => {
      if (this.disposed || this.homes.length < 2) return
      const updated = await syncSandboxUsers(this.homes)
      if (updated.length) this.options.onSynced?.(updated)
    }).catch(() => {})
    this.running = next
    return next
  }

  private schedule(delay = this.options.debounceMs ?? DEBOUNCE_MS): void {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.sync()
    }, delay)
    this.timer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    if (this.poll) clearInterval(this.poll)
    for (const watcher of this.watchers) watcher.close()
    this.watchers = []
  }
}
