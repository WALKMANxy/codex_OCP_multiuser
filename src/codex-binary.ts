import * as childProcess from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { posix as posixPath, win32 as win32Path } from "node:path"

export type CodexBinaryKind = "override" | "native" | "cmd-shell" | "posix-bin"

export class CodexNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CodexNotFoundError"
  }
}

const NOT_FOUND = "The Codex CLI was not found. Install it or set codexPath in the plugin options."

/** `C:\x` or `\\server\share`: not `\x` (drive-relative) and not `C:x` (relative to that drive's folder). */
function windowsAbsolute(path: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path)
}

/** Absolute on either platform: a bare or relative name would be searched in the working folder. */
function absolute(path: string): boolean {
  return windowsAbsolute(path) || (path.startsWith("/") && !path.startsWith("//"))
}

export interface ResolvedCodexBinary {
  /** What is spawned: the binary itself, or ComSpec for a `.cmd` wrapper. */
  readonly command: string
  readonly kind: CodexBinaryKind
  /** The binary or wrapper found on disk. */
  readonly resolvedPath: string | null
}

export interface ResolveCodexBinaryOptions {
  /** Explicit path from plugin options or the registry. */
  readonly codexPath?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly isFile?: (path: string) => boolean
}

/** Env keys that would point Codex at another account, endpoint or home than the profile's. */
export const CODEX_FOREIGN_AUTH_ENV_KEYS: readonly string[] = [
  "CODEX_HOME",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT_ID",
  "CODEX_ACCESS_TOKEN",
  "CODEX_REMOTE_TOKEN",
  "CODEX_REFRESH_TOKEN",
]
const FOREIGN_ENV_PREFIXES = ["AZURE_OPENAI_"]

export function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, target: string): string | undefined {
  if (env[target] !== undefined) return env[target]
  const lower = target.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

/**
 * The environment for one profile's app-server: the base env without any variable that could
 * redirect Codex to another account, endpoint or home (any letter case, as Windows env names
 * are case-insensitive), plus `CODEX_HOME` set to the profile's home.
 */
export function buildCodexSpawnEnv(codexHome: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const blocked = new Set(CODEX_FOREIGN_AUTH_ENV_KEYS.map((k) => k.toLowerCase()))
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    const lower = key.toLowerCase()
    if (blocked.has(lower)) continue
    if (FOREIGN_ENV_PREFIXES.some((p) => lower.startsWith(p.toLowerCase()))) continue
    env[key] = value
  }
  env.CODEX_HOME = codexHome
  return env
}

function defaultIsFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Absolute folders only (PATH and env-derived install folders): a relative entry (`.`, `node_modules\.bin`) would resolve inside the project. */
function absoluteDir(path: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? windowsAbsolute(path) : posixPath.isAbsolute(path)
}

function splitPath(value: string | undefined, platform: NodeJS.Platform): string[] {
  if (!value) return []
  return value
    .split(platform === "win32" ? ";" : ":")
    .map((p) => p.trim().replace(/^"(.*)"$/, "$1"))
    .filter((p) => absoluteDir(p, platform))
}

/**
 * Finds the Codex CLI: an explicit absolute path first, then the absolute PATH entries, then the
 * standard install locations (the official Windows installer, npm global shims, Homebrew and
 * `~/.local/bin`). Never returns a bare name: Windows would look for it in the working folder
 * (the project) first. Throws {@link CodexNotFoundError} when nothing is found.
 */
export function resolveCodexBinary(options: ResolveCodexBinaryOptions = {}): ResolvedCodexBinary {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const isFile = options.isFile ?? defaultIsFile
  const pathApi = platform === "win32" ? win32Path : posixPath
  const classify = (path: string, kind: CodexBinaryKind): ResolvedCodexBinary => {
    if (platform === "win32" && /\.(cmd|bat)$/i.test(path)) {
      const comspec = getEnvCaseInsensitive(env, "ComSpec")?.trim()
      const root = getEnvCaseInsensitive(env, "SystemRoot")?.trim()
      const shell = comspec && windowsAbsolute(comspec) ? comspec
        : win32Path.join(root && windowsAbsolute(root) ? root : "C:\\Windows", "System32", "cmd.exe")
      return { command: shell, kind: "cmd-shell", resolvedPath: path }
    }
    return { command: path, kind, resolvedPath: path }
  }

  if (options.codexPath?.trim()) {
    const raw = options.codexPath.trim()
    const expanded = raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\") ? pathApi.join(home, raw.slice(1)) : raw
    if (platform === "win32" ? !windowsAbsolute(expanded) : !pathApi.isAbsolute(expanded)) {
      throw new CodexNotFoundError("codexPath must be an absolute path to the Codex CLI.")
    }
    return classify(expanded, "override")
  }

  const dirs = splitPath(getEnvCaseInsensitive(env, "PATH"), platform)
  if (platform === "win32") {
    const names = ["codex.exe", "codex.cmd", "codex.bat"]
    const local = getEnvCaseInsensitive(env, "LOCALAPPDATA") || pathApi.join(home, "AppData", "Local")
    const roaming = getEnvCaseInsensitive(env, "APPDATA") || pathApi.join(home, "AppData", "Roaming")
    const known = [
      pathApi.join(local, "Programs", "OpenAI", "Codex", "bin"),
      pathApi.join(roaming, "npm"),
    ]
    for (const dir of [...dirs, ...known].filter((dir) => absoluteDir(dir, platform))) {
      for (const name of names) {
        const candidate = pathApi.join(dir, name)
        if (isFile(candidate)) return classify(candidate, "native")
      }
    }
  } else {
    const known = [pathApi.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
    for (const dir of [...dirs, ...known].filter((dir) => absoluteDir(dir, platform))) {
      const candidate = pathApi.join(dir, "codex")
      if (isFile(candidate)) return { command: candidate, kind: "posix-bin", resolvedPath: candidate }
    }
  }
  throw new CodexNotFoundError(NOT_FOUND)
}

function quoteCmdExeToken(value: string): string {
  if (value === "") return '""'
  if (/[\s"&|<>^()%!,;=]/.test(value)) {
    return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`
  }
  return value
}

/**
 * Spawns Codex with `shell: false` and `windowsHide: true`. A `.cmd` wrapper (npm shim) goes
 * through `ComSpec /d /s /c` with verbatim arguments; arguments are only flags here, and any
 * character cmd.exe could expand or split on is refused rather than escaped.
 */
export function spawnCodex(
  resolved: ResolvedCodexBinary,
  args: readonly string[],
  spawnOptions: SpawnOptions = {},
  spawnFn: typeof childProcess.spawn = childProcess.spawn,
): ChildProcess {
  if (!absolute(resolved.command) || (resolved.kind === "cmd-shell" && !absolute(resolved.resolvedPath ?? ""))) {
    throw new CodexNotFoundError("Refusing to start Codex from a bare or relative path.")
  }
  if (resolved.kind === "cmd-shell") {
    const target = resolved.resolvedPath!
    for (const value of [target, ...args]) {
      if (/[\r\n\0"%!]/.test(value)) {
        throw new Error('Arguments containing ", %, !, newline or null characters cannot be passed to a Windows .cmd wrapper')
      }
    }
    const inner = [quoteCmdExeToken(target), ...args.map(quoteCmdExeToken)].join(" ")
    return spawnFn(resolved.command, ["/d", "/s", "/c", `"${inner}"`], {
      ...spawnOptions,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
  }
  return spawnFn(resolved.command, [...args], { ...spawnOptions, shell: false, windowsHide: true })
}
