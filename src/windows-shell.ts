import { lstatSync } from "node:fs"
import { win32 as win32Path } from "node:path"

/**
 * Codex runs every command through the shell it detects once per app-server process. On Windows
 * that is always PowerShell, found from the app-server's own PATH: `pwsh` on PATH, then
 * `C:\Program Files\PowerShell\7\pwsh.exe`, then `powershell` on PATH, then the System32 copy
 * (codex-rs `shell_detect::default_user_shell`). Codex has no config key or thread parameter for
 * it, and on Windows it ignores any user default shell.
 *
 * The Microsoft Store PowerShell (an MSIX app execution alias under `WindowsApps`) can't be
 * started under the restricted token of Codex's unelevated Windows sandbox
 * (`CreateProcessAsUserW failed: 5`), and Codex 0.174 only swaps it out for the elevated and MXC
 * sandboxes. So when Codex would pick the Store PowerShell, the app-server gets a PATH where it
 * picks a regular one instead: a regular PowerShell 7 (on PATH or in Program Files) goes first,
 * otherwise the Store PowerShell folders are left out and Codex falls back to Windows PowerShell
 * 5.1. Any other pick, including one the user made by ordering PATH, is left alone.
 */

const PWSH_FALLBACK = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
const POWERSHELL_FALLBACK = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"

/** Codex's own test (`is_inaccessible_windows_apps_powershell_path`). */
export function isStorePowerShell(path: string): boolean {
  const parts = path.split(/[\\/]/)
  const at = parts.findIndex((part) => part.toLowerCase() === "windowsapps")
  const next = at < 0 ? undefined : parts[at + 1]?.toLowerCase()
  return next !== undefined && (next === "pwsh.exe" || next === "powershell.exe" || next.startsWith("microsoft.powershell"))
}

/** An app execution alias can be `lstat`ed but not `stat`ed (EACCES), so only `lstat` is used. */
function defaultExists(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

function unquote(entry: string): string {
  return entry.trim().replace(/^"(.*)"$/, "$1")
}

function absolute(dir: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(dir)
}

export interface ShellProbe {
  readonly platform?: NodeJS.Platform
  readonly exists?: (path: string) => boolean
}

/** The PowerShell Codex would pick with this PATH, or undefined when it would fall back to cmd. */
export function codexWindowsShell(pathValue: string | undefined, exists: (path: string) => boolean = defaultExists): string | undefined {
  const dirs = (pathValue ?? "").split(";").map(unquote).filter(absolute)
  const which = (file: string) => dirs.map((dir) => win32Path.join(dir, file)).find(exists)
  return which("pwsh.exe")
    ?? (exists(PWSH_FALLBACK) ? PWSH_FALLBACK : undefined)
    ?? which("powershell.exe")
    ?? (exists(POWERSHELL_FALLBACK) ? POWERSHELL_FALLBACK : undefined)
}

/**
 * The PATH for the app-server, or undefined to keep it as is: unchanged unless Codex would pick
 * the Store PowerShell.
 */
export function sandboxShellPath(pathValue: string | undefined, probe: ShellProbe & { programFiles?: string } = {}): string | undefined {
  if ((probe.platform ?? process.platform) !== "win32" || !pathValue) return undefined
  const exists = probe.exists ?? defaultExists
  const picked = codexWindowsShell(pathValue, exists)
  if (!picked || !isStorePowerShell(picked)) return undefined
  const entries = pathValue.split(";")
  const dirs = entries.map(unquote).filter(absolute)
  const installed = [PWSH_FALLBACK, ...(probe.programFiles && absolute(probe.programFiles) ? [win32Path.join(probe.programFiles, "PowerShell", "7", "pwsh.exe")] : [])]
  const regular = [...dirs.map((dir) => win32Path.join(dir, "pwsh.exe")), ...installed]
    .find((candidate) => !isStorePowerShell(candidate) && exists(candidate))
  if (regular) return `${win32Path.dirname(regular)};${pathValue}`
  const storeFolder = (entry: string) => {
    const dir = unquote(entry)
    return isStorePowerShell(win32Path.join(dir, "pwsh.exe")) || isStorePowerShell(win32Path.join(dir, "powershell.exe"))
  }
  return entries.filter((entry) => !storeFolder(entry)).join(";")
}

/**
 * `env` with the PATH from {@link sandboxShellPath} (every letter case of the key, as Windows env
 * names are case-insensitive). Returns `env` itself when nothing changes.
 */
export function withSandboxShell(env: NodeJS.ProcessEnv, probe: ShellProbe = {}): NodeJS.ProcessEnv {
  if ((probe.platform ?? process.platform) !== "win32") return env
  const keys = Object.keys(env).filter((key) => key.toLowerCase() === "path")
  const primary = keys.includes("PATH") ? "PATH" : keys[0]
  if (!primary) return env
  const programFiles = Object.entries(env).find(([key]) => key.toLowerCase() === "programfiles")?.[1]
  const next = sandboxShellPath(env[primary], { ...probe, platform: "win32", programFiles })
  if (next === undefined) return env
  const result = { ...env }
  for (const key of keys) result[key] = next
  return result
}
