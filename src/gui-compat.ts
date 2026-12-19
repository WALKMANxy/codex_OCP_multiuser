// Ships both desktop GUIs and lets the running OpenCode pick the one it can load.
//
// OpenCode resolves a plugin's desktop GUI through the single `./gui-experimental` export of its
// package.json, with Bun's resolver (no custom export conditions):
//   - OpenCode <= 2.5 loads only a CommonJS bundle there (`dist/gui-experimental.cjs`, Electron/Solid).
//   - OpenCode >= 2.6 loads only a Psychoscript `plugin.toml` there (`gui/plugin.toml`) and ignores
//     the bundle ("legacy Electron .cjs GUI bundle is no longer supported").
// No single target serves both, so the package ships the 2.6+ target and the server half, which
// loads on every version, asks the running host's own resolver which format it understands and
// points the installed package's export at it.
//
// OpenCode reads that export before any plugin code runs and Bun caches package.json for the life
// of the process, so a switch only shows from the server's next start. On older OpenCode the
// plugin therefore restarts the background service (`opencode service restart`) itself, once per
// plugin version, and only while the service has just booted (no session can be running yet).
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const GUI_EXPORT = "./gui-experimental"
export const LEGACY_GUI_TARGET = "./dist/gui-experimental.cjs"
export const PSYCHOSCRIPT_GUI_TARGET = "./gui/plugin.toml"

export type GuiFormat = "psychoscript" | "legacy-cjs"

type HostResolve = (input: { readonly directory: string; readonly name?: string }) => { readonly gui?: unknown }

/**
 * Which GUI format the running OpenCode loads, from its own resolver (`@opencode/plugin/host`,
 * which the plugin runtime maps to the host's instance): a folder holding only `plugin.toml`
 * resolves to a Psychoscript GUI on 2.6+ and to nothing before. `undefined` when it can't tell.
 */
export async function detectHostGuiFormat(resolveOverride?: HostResolve): Promise<GuiFormat | undefined> {
  let resolve = resolveOverride
  if (!resolve) {
    try {
      const mod = (await import("@opencode/plugin/host")) as { Host?: { resolve?: HostResolve }; resolve?: HostResolve }
      resolve = mod.Host?.resolve ?? mod.resolve
    } catch {
      return undefined
    }
  }
  if (typeof resolve !== "function") return undefined
  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), "ocp-gui-probe-"))
    writeFileSync(join(dir, "plugin.toml"), 'id = "gui-probe"\nname = "probe"\nversion = "0.0.0"\ncontract = "1.0"\n')
    const gui = resolve({ directory: dir })?.gui
    if (gui && typeof gui === "object" && (gui as { format?: unknown }).format === "psychoscript") return "psychoscript"
    // Older hosts only know `gui-experimental.cjs`/`.js` at a folder's root: the probe finds nothing.
    if (gui === undefined || typeof gui === "string") return "legacy-cjs"
    return undefined
  } catch {
    return undefined
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  }
}

export interface GuiSyncResult {
  readonly format: GuiFormat | undefined
  /** The export was rewritten: the other GUI loads from OpenCode's next start. */
  readonly switched: boolean
  readonly reason?: "undetected" | "missing-target" | "unchanged" | "error"
  readonly error?: string
}

export interface GuiSyncOptions {
  /** The package root (holding package.json). Defaults to the folder above this file's `src/`. */
  readonly packageRoot?: string
  readonly detect?: () => Promise<GuiFormat | undefined>
}

const defaultPackageRoot = () => dirname(dirname(fileURLToPath(import.meta.url)))

const exists = (path: string) => {
  try {
    return statSync(path).isFile() || statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Points the package's `./gui-experimental` export at the GUI the running OpenCode loads. */
export async function syncGuiExport(opts: GuiSyncOptions = {}): Promise<GuiSyncResult> {
  const format = await (opts.detect ?? (() => detectHostGuiFormat()))()
  if (!format) return { format, switched: false, reason: "undetected" }
  const root = opts.packageRoot ?? defaultPackageRoot()
  try {
    const pkgPath = join(root, "package.json")
    const raw = readFileSync(pkgPath, "utf8")
    const pkg = JSON.parse(raw) as { exports?: Record<string, unknown> }
    if (!pkg.exports || typeof pkg.exports !== "object") return { format, switched: false, reason: "missing-target" }
    const want = format === "psychoscript" ? PSYCHOSCRIPT_GUI_TARGET : LEGACY_GUI_TARGET
    if (pkg.exports[GUI_EXPORT] === want) return { format, switched: false, reason: "unchanged" }
    if (!exists(join(root, want))) return { format, switched: false, reason: "missing-target" }
    // A git checkout (`file://` install) is rewritten too: on 2.6+ it already matches the tracked
    // default, so only a checkout running on older OpenCode shows package.json as changed.
    pkg.exports = { ...pkg.exports, [GUI_EXPORT]: want }
    const tmp = `${pkgPath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(pkg, null, 2)}\n`)
    renameSync(tmp, pkgPath)
    return { format, switched: true }
  } catch (err) {
    return { format, switched: false, reason: "error", error: err instanceof Error ? err.message : String(err) }
  }
}

/** Records the package version that already restarted the service for the legacy GUI (once per version). */
export const RESTART_MARKER = ".gui-restart-done"
/** A service older than this may be running sessions, so it is never restarted. */
export const RESTART_MAX_UPTIME_MS = 60_000

export type RestartSkip = "not-service" | "not-compiled" | "uptime" | "already-restarted" | "scheduled-elsewhere" | "error"

export interface RestartOptions {
  readonly packageRoot?: string
  /** Seconds the process has run (default `process.uptime()`). */
  readonly uptime?: () => number
  readonly argv?: readonly string[]
  readonly execPath?: string
  readonly spawn?: (command: string, args: readonly string[]) => void
  /** Lets every plugin in this service switch its GUI before the restart (default 3 s). */
  readonly delayMs?: number
  /** Shared by all plugins of one service process, so only the first schedules a restart. */
  readonly lockPath?: string
}

const spawnDetached = (command: string, args: readonly string[]) => {
  // Detached so it outlives the service it stops; it then starts the replacement itself.
  const child = spawn(command, [...args], { detached: true, stdio: "ignore", windowsHide: true })
  child.on("error", () => {})
  child.unref()
}

/**
 * Restarts OpenCode's background service so it re-reads the switched GUI export: runs the service's
 * own executable with `service restart` (which stops this process and starts a fresh one; the
 * desktop app reconnects to it). Refuses unless this process is the compiled `serve --service`
 * daemon, it booted under a minute ago, and this package version has not restarted it before.
 */
export function restartServiceForGui(opts: RestartOptions = {}): { restarted: true } | { restarted: false; reason: RestartSkip; error?: string } {
  const argv = opts.argv ?? process.argv
  if (!argv.includes("serve") || !argv.includes("--service")) return { restarted: false, reason: "not-service" }
  const execPath = opts.execPath ?? process.execPath
  const runtime = basename(execPath, extname(execPath)).toLowerCase()
  // A dev server run through bun/node: there is no `opencode` executable to call.
  if (runtime === "bun" || runtime === "node" || runtime === "nodejs") return { restarted: false, reason: "not-compiled" }
  if ((opts.uptime ?? process.uptime)() * 1000 > RESTART_MAX_UPTIME_MS) return { restarted: false, reason: "uptime" }
  const root = opts.packageRoot ?? defaultPackageRoot()
  const marker = join(root, RESTART_MARKER)
  try {
    // Keyed by version: an update that keeps the folder (and this file) still gets its one restart.
    const version = String((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version ?? "")
    let done = ""
    try {
      done = readFileSync(marker, "utf8").trim()
    } catch {}
    if (done === version) return { restarted: false, reason: "already-restarted" }
    // Several of these plugins may switch in the same boot: one restart serves them all.
    const lock = opts.lockPath ?? join(tmpdir(), `opencode-gui-restart-${process.pid}`)
    try {
      // A lock older than this service is a previous process's that had the same pid.
      if (statSync(lock).mtimeMs < Date.now() - (opts.uptime ?? process.uptime)() * 1000 - 1_000) rmSync(lock, { force: true })
    } catch {}
    try {
      writeFileSync(lock, `${version}\n`, { flag: "wx" })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        writeFileSync(marker, `${version}\n`)
        return { restarted: false, reason: "scheduled-elsewhere" }
      }
      throw err
    }
    // Written first: a switch that does not stick must never turn into a restart loop.
    writeFileSync(marker, `${version}\n`)
    const run = () => {
      try {
        ;(opts.spawn ?? spawnDetached)(execPath, ["service", "restart"])
      } catch {}
    }
    const delay = opts.delayMs ?? 3_000
    if (delay > 0) setTimeout(run, delay)
    else (opts.spawn ?? spawnDetached)(execPath, ["service", "restart"])
    return { restarted: true }
  } catch (err) {
    return { restarted: false, reason: "error", error: err instanceof Error ? err.message : String(err) }
  }
}

export interface EnsureGuiOptions extends GuiSyncOptions {
  /** Restart the service after switching back to the legacy GUI on OpenCode <= 2.5 (default on). */
  readonly autoRestart?: boolean
  readonly restart?: Omit<RestartOptions, "packageRoot">
}

let started: Promise<GuiSyncResult> | undefined

/** Runs `syncGuiExport` once per process, restarts an older OpenCode to apply it, and logs; never throws. */
export function ensureGuiExport(label: string, opts: EnsureGuiOptions = {}): Promise<GuiSyncResult> {
  started ??= syncGuiExport(opts).then(
    (res) => {
      if (res.switched && res.format === "legacy-cjs" && opts.autoRestart !== false) {
        const restart = restartServiceForGui({ ...opts.restart, packageRoot: opts.packageRoot })
        if (restart.restarted || restart.reason === "scheduled-elsewhere") {
          console.warn(`${label}: this OpenCode loads legacy (.cjs) desktop GUIs; switched the plugin's GUI and restarting the background service to load it.`)
          return res
        }
        console.warn(
          `${label}: this OpenCode loads legacy (.cjs) desktop GUIs; switched the plugin's GUI to it. Restart OpenCode (opencode service restart) to load it (${restart.reason}).`,
        )
      } else if (res.switched) {
        console.warn(
          `${label}: this OpenCode loads ${res.format === "psychoscript" ? "Psychoscript (plugin.toml)" : "legacy (.cjs)"} desktop GUIs; switched the plugin's GUI to it. Restart OpenCode once to load it.`,
        )
      } else if (res.reason === "error") {
        console.warn(`${label}: could not switch the desktop GUI: ${res.error}`)
      }
      return res
    },
    (err) => ({ format: undefined, switched: false, reason: "error" as const, error: String(err) }),
  )
  return started
}
