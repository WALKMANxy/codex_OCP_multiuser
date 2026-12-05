import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { relative, resolve, isAbsolute } from "node:path"

/**
 * Creates `dir` readable only by the current user. POSIX: mode 0700. Windows: folders inside the
 * user's profile folder are already private; elsewhere (a profile on another drive, where
 * Authenticated Users usually inherit modify rights), a newly created folder drops inherited
 * access and grants only the current user. Best effort: a failure never breaks a turn.
 */
export function createPrivateDir(
  dir: string,
  opts: { platform?: NodeJS.Platform; home?: string; exec?: typeof execFileSync } = {},
): void {
  const platform = opts.platform ?? process.platform
  const existed = existsSync(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (platform !== "win32") {
    try {
      chmodSync(dir, 0o700)
    } catch {}
    return
  }
  if (existed || isInside(opts.home ?? homedir(), dir)) return
  const user = windowsAccount()
  if (!user) return
  try {
    ;(opts.exec ?? execFileSync)("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    })
  } catch {}
}

/** Writes a file readable only by the current user (also tightening an existing file on POSIX). */
export function writePrivateFile(path: string, text: string, platform: NodeJS.Platform = process.platform): void {
  writeFileSync(path, text, { encoding: "utf8", mode: 0o600 })
  if (platform !== "win32") {
    try {
      chmodSync(path, 0o600)
    } catch {}
  }
}

/**
 * Like {@link writePrivateFile}, but readers never see a half-written file: write a unique temp
 * file next to it, then rename over the target.
 */
export function writePrivateFileAtomic(path: string, text: string, platform: NodeJS.Platform = process.platform): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600, flag: "wx" })
    if (platform !== "win32") chmodSync(tmp, 0o600)
    // Windows can refuse a rename for a moment while another process (an antivirus scan, a
    // reader) has the target open.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path)
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (attempt >= 4 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err
      }
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {}
    throw err
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent).toLowerCase(), resolve(child).toLowerCase())
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel))
}

export function windowsAccount(): string | null {
  try {
    // icacls runs without a shell (execFile), so spaces and non-ASCII letters are fine; only
    // characters that can't be in an account name, or would change the grant syntax, are refused.
    const bad = /[\u0000-\u001f":\\/*?<>|]/
    const name = userInfo().username
    if (!name || bad.test(name)) return null
    const domain = process.env.USERDOMAIN
    return domain && !bad.test(domain) ? `${domain}\\${name}` : name
  } catch {
    return null
  }
}
