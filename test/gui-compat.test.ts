import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  GUI_EXPORT,
  LEGACY_GUI_TARGET,
  PSYCHOSCRIPT_GUI_TARGET,
  RESTART_MARKER,
  detectHostGuiFormat,
  restartServiceForGui,
  syncGuiExport,
} from "../src/gui-compat.js"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A package shipping both GUIs, as npm installs it (under node_modules) unless `dev`. */
function makePackage(target: string, opts: { dev?: boolean; withToml?: boolean } = {}): string {
  const base = mkdtempSync(join(tmpdir(), "gui-compat-"))
  dirs.push(base)
  const root = opts.dev ? base : join(base, "node_modules", "pkg")
  mkdirSync(join(root, "dist"), { recursive: true })
  mkdirSync(join(root, "gui"), { recursive: true })
  writeFileSync(join(root, "dist", "gui-experimental.cjs"), "")
  if (opts.withToml !== false) writeFileSync(join(root, "gui", "plugin.toml"), 'id = "pkg"\n')
  if (opts.dev) mkdirSync(join(root, ".git"))
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "pkg", version: "1.0.0", exports: { ".": "./src/index.ts", [GUI_EXPORT]: target } }, null, 2),
  )
  return root
}

const exportOf = (root: string) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports[GUI_EXPORT]

describe("detectHostGuiFormat", () => {
  test("a 2.6+ resolver that finds the probe's plugin.toml means Psychoscript", async () => {
    const format = await detectHostGuiFormat(() => ({ gui: { format: "psychoscript", manifest: "file:///x/plugin.toml" } }))
    expect(format).toBe("psychoscript")
  })

  test("an older resolver that finds no GUI (or a bundle path) means legacy", async () => {
    expect(await detectHostGuiFormat(() => ({}))).toBe("legacy-cjs")
    expect(await detectHostGuiFormat(() => ({ gui: "file:///x/gui-experimental.cjs" }))).toBe("legacy-cjs")
  })

  test("a resolver that throws or answers something unknown is undetected", async () => {
    expect(await detectHostGuiFormat(() => { throw new Error("boom") })).toBeUndefined()
    expect(await detectHostGuiFormat(() => ({ gui: { format: "future" } }))).toBeUndefined()
  })

  test("the probe hands the resolver a folder holding plugin.toml, and removes it", async () => {
    let seen = ""
    await detectHostGuiFormat(({ directory }) => {
      seen = directory
      expect(readFileSync(join(directory, "plugin.toml"), "utf8")).toContain("id =")
      return {}
    })
    expect(() => readFileSync(join(seen, "plugin.toml"))).toThrow()
  })

  test("the real @opencode/plugin host in this checkout answers (legacy on 2.4.x)", async () => {
    expect(await detectHostGuiFormat()).toBe("legacy-cjs")
  })
})

describe("syncGuiExport", () => {
  test("on 2.6+ an installed package switches to plugin.toml", async () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    const res = await syncGuiExport({ packageRoot: root, detect: async () => "psychoscript" })
    expect(res).toEqual({ format: "psychoscript", switched: true })
    expect(exportOf(root)).toBe(PSYCHOSCRIPT_GUI_TARGET)
    // Other exports are kept.
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).exports["."]).toBe("./src/index.ts")
  })

  test("on older OpenCode a package left on plugin.toml switches back to the bundle", async () => {
    const root = makePackage(PSYCHOSCRIPT_GUI_TARGET)
    const res = await syncGuiExport({ packageRoot: root, detect: async () => "legacy-cjs" })
    expect(res.switched).toBe(true)
    expect(exportOf(root)).toBe(LEGACY_GUI_TARGET)
  })

  test("nothing changes when the export already matches", async () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    const res = await syncGuiExport({ packageRoot: root, detect: async () => "legacy-cjs" })
    expect(res).toMatchObject({ switched: false, reason: "unchanged" })
  })

  test("nothing changes when the host can't be told", async () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    const res = await syncGuiExport({ packageRoot: root, detect: async () => undefined })
    expect(res).toMatchObject({ switched: false, reason: "undetected" })
    expect(exportOf(root)).toBe(LEGACY_GUI_TARGET)
  })

  test("a missing target is never pointed at", async () => {
    const root = makePackage(LEGACY_GUI_TARGET, { withToml: false })
    const res = await syncGuiExport({ packageRoot: root, detect: async () => "psychoscript" })
    expect(res).toMatchObject({ switched: false, reason: "missing-target" })
    expect(exportOf(root)).toBe(LEGACY_GUI_TARGET)
  })

  test("a git checkout (file:// install) switches too", async () => {
    const root = makePackage(PSYCHOSCRIPT_GUI_TARGET, { dev: true })
    expect((await syncGuiExport({ packageRoot: root, detect: async () => "legacy-cjs" })).switched).toBe(true)
    expect(exportOf(root)).toBe(LEGACY_GUI_TARGET)
  })
})

describe("restartServiceForGui", () => {
  const service = { argv: ["bun", "/$bunfs/root/opencode", "serve", "--service"], execPath: "C:/OpenCode/opencode-cli.exe" }

  function run(root: string, over: Partial<Parameters<typeof restartServiceForGui>[0]> = {}) {
    const calls: Array<[string, readonly string[]]> = []
    const res = restartServiceForGui({
      ...service,
      packageRoot: root,
      uptime: () => 5,
      spawn: (command, args) => void calls.push([command, args]),
      delayMs: 0,
      lockPath: join(root, `lock-${Math.random()}`),
      ...over,
    })
    return { res, calls }
  }

  test("a freshly booted compiled service restarts itself through its own executable", () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    const { res, calls } = run(root)
    expect(res).toEqual({ restarted: true })
    expect(calls).toEqual([["C:/OpenCode/opencode-cli.exe", ["service", "restart"]]])
    expect(readFileSync(join(root, RESTART_MARKER), "utf8").trim()).toBe("1.0.0")
  })

  test("restarts at most once per plugin version", () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    expect(run(root).res.restarted).toBe(true)
    const again = run(root)
    expect(again.res).toEqual({ restarted: false, reason: "already-restarted" })
    expect(again.calls).toEqual([])
    // An update that kept the folder gets its own restart.
    const pkgPath = join(root, "package.json")
    writeFileSync(pkgPath, JSON.stringify({ ...JSON.parse(readFileSync(pkgPath, "utf8")), version: "1.0.1" }))
    expect(run(root).res.restarted).toBe(true)
  })

  test("a service that has run for a while may have sessions: never restarted", () => {
    const { res, calls } = run(makePackage(LEGACY_GUI_TARGET), { uptime: () => 120 })
    expect(res).toEqual({ restarted: false, reason: "uptime" })
    expect(calls).toEqual([])
  })

  test("only the background service restarts, and only as the compiled executable", () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    expect(run(root, { argv: ["opencode", "run", "hi"] }).res).toMatchObject({ reason: "not-service" })
    expect(run(root, { execPath: "/usr/local/bin/bun" }).res).toMatchObject({ reason: "not-compiled" })
    expect(run(root, { execPath: "C:/node/node.exe" }).res).toMatchObject({ reason: "not-compiled" })
  })

  test("when several plugins switch in one boot, only the first restarts", () => {
    const a = makePackage(LEGACY_GUI_TARGET)
    const b = makePackage(LEGACY_GUI_TARGET)
    const lockPath = join(a, "shared-lock")
    expect(run(a, { lockPath }).res).toEqual({ restarted: true })
    const second = run(b, { lockPath })
    expect(second.res).toEqual({ restarted: false, reason: "scheduled-elsewhere" })
    expect(second.calls).toEqual([])
  })

  test("a lock left by an earlier process with the same pid is ignored", () => {
    const root = makePackage(LEGACY_GUI_TARGET)
    const lockPath = join(root, "stale-lock")
    writeFileSync(lockPath, "0.9.0\n")
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(lockPath, old, old)
    expect(run(root, { lockPath }).res).toEqual({ restarted: true })
  })

  test("a failing spawn is reported, not thrown", () => {
    const { res } = run(makePackage(LEGACY_GUI_TARGET), { spawn: () => { throw new Error("ENOENT") } })
    expect(res).toEqual({ restarted: false, reason: "error", error: "ENOENT" })
  })
})
