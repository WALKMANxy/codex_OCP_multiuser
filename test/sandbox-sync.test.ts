import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SANDBOX_USERS_FILE, SandboxUsersSync, syncSandboxUsers } from "../src/sandbox-sync.js"

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "sandbox-sync-")) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

const users = (password: string, version = 5) =>
  JSON.stringify({ version, offline: { username: "CodexSandboxOffline", password }, online: { username: "CodexSandboxOnline", password: `${password}-on` } })

/** A profile home, with its copy written at `at` (seconds) when given. */
function home(name: string, text?: string, at?: number): string {
  const dir = join(root, name)
  mkdirSync(join(dir, ".sandbox-secrets"), { recursive: true })
  if (text !== undefined) {
    writeFileSync(join(dir, SANDBOX_USERS_FILE), text)
    if (at !== undefined) utimesSync(join(dir, SANDBOX_USERS_FILE), at, at)
  }
  return dir
}
const read = (dir: string) => readFileSync(join(dir, SANDBOX_USERS_FILE), "utf8")

describe("sandbox account passwords shared by every profile", () => {
  test("the copy written last goes to the others, with its own time, and leaves no temp file", async () => {
    const work = home("work", users("old"), 1_000)
    const main = home("main", users("new"), 2_000)
    const third = home("third", users("older"), 500)
    expect((await syncSandboxUsers([work, main, third])).sort()).toEqual([third, work].sort())
    expect(read(work)).toBe(users("new"))
    expect(read(third)).toBe(users("new"))
    expect(statSync(join(work, SANDBOX_USERS_FILE)).mtimeMs).toBe(statSync(join(main, SANDBOX_USERS_FILE)).mtimeMs)
    expect(readdirSync(join(work, ".sandbox-secrets"))).toEqual(["sandbox_users.json"])
    // In step: nothing more to do.
    expect(await syncSandboxUsers([work, main, third])).toEqual([])
  })

  test("a home never set up, an unreadable copy, or another setup version is left alone", async () => {
    const fresh = home("fresh")
    const partial = home("partial", "{\"version\":5,\"offline\":", 1_000)
    const other = home("other", users("v4", 4), 1_000)
    const main = home("main", users("new"), 2_000)
    expect(await syncSandboxUsers([fresh, partial, other, main])).toEqual([])
    expect(readdirSync(join(fresh, ".sandbox-secrets"))).toEqual([])
    expect(read(partial)).toBe("{\"version\":5,\"offline\":")
    expect(read(other)).toBe(users("v4", 4))
    // A partial newest copy (Codex still writing it) is never the source either.
    const work = home("work", users("old"), 1_000)
    writeFileSync(join(main, SANDBOX_USERS_FILE), "{")
    expect(await syncSandboxUsers([work, main])).toEqual([])
    expect(read(work)).toBe(users("old"))
  })

  test("only on Windows; a setup in one home reaches the others", async () => {
    const work = home("work", users("a"), 1_000)
    const main = home("main", users("a"), 1_000)
    const synced: string[][] = []
    const off = new SandboxUsersSync({ platform: "linux", debounceMs: 1, pollMs: 20 })
    off.setHomes([work, main])
    writeFileSync(join(main, SANDBOX_USERS_FILE), users("b"))
    await off.sync()
    expect(read(work)).toBe(users("a"))
    off.dispose()

    const sync = new SandboxUsersSync({ platform: "win32", debounceMs: 1, pollMs: 20, onSynced: (homes) => synced.push(homes) })
    try {
      sync.setHomes([work, main])
      for (let i = 0; i < 100 && read(work) !== users("b"); i++) await new Promise((r) => setTimeout(r, 20))
      expect(read(work)).toBe(users("b"))
      expect(synced).toEqual([[work]])
    } finally {
      sync.dispose()
    }
  })
})
