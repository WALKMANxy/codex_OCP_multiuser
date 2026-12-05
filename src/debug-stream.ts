import { appendFileSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

/** Opt-in: CODEX_MULTIUSER_DEBUG_STREAM=1 logs each turn's raw stream for diagnosis. */
export const DEBUG_STREAM_ENV = "CODEX_MULTIUSER_DEBUG_STREAM"
const MAX_STRING = 2_000

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bya29\.[0-9A-Za-z_-]+/g,
  // OAuth query parameters: sign-in URLs carry PKCE state and codes.
  /([?&](?:code|state|code_challenge|code_verifier|id_token|access_token|refresh_token)=)[^&\s"']+/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g,
  // key=value / "key": "value" where the key names a secret, also inside longer names
  // (access_token, client_secret, OPENAI_API_KEY). Short or plain-word values ("token: expired",
  // "authorization: required") stay.
  /(?<![A-Za-z0-9])((?:[A-Za-z0-9]+[_.-])*(?:api[_-]?key|token|secret|password|passwd|credentials?|authorization)["']?\s*[:=]\s*["']?)(?!<redacted>)(?=[^\s"',;&]*\d|[^\s"',;&]{16})[^\s"',;&]{8,}/gi,
]
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** The home folder as a pattern; on Windows any case and either slash. */
function homePattern(home: string, platform: NodeJS.Platform): RegExp | null {
  if (!home || home.length <= 3) return null
  if (platform !== "win32") return new RegExp(`${escapeRegExp(home)}(?![A-Za-z0-9])`, "g")
  const parts = home.split(/[\\/]+/).filter(Boolean).map(escapeRegExp)
  return new RegExp(`${parts.join("[\\\\/]+")}(?![A-Za-z0-9])`, "gi")
}

/** Masks tokens, keys, emails and the home folder path in one string. */
export function redactSecrets(text: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  const homeRe = homePattern(home, platform)
  let out = homeRe ? text.replace(homeRe, "~") : text
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix) => (typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}<redacted>` : "<redacted>"))
  }
  return out.replace(EMAIL_RE, "<email>")
}
/** Drops thinking signatures and env, masks secrets, caps long strings. */
export function redactForDebug(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth]"
  if (typeof value === "string") {
    const capped = value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}. [${value.length - MAX_STRING} more chars]` : value
    return redactSecrets(capped)
  }
  if (Array.isArray(value)) return value.map((v) => redactForDebug(v, depth + 1))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value)) {
      if (key === "signature" || key === "env") continue
      out[key] = redactForDebug(v, depth + 1)
    }
    return out
  }
  return value
}

export interface StreamDebugLog {
  readonly path: string
  spawn(args: readonly string[]): void
  line(raw: string): void
  sent(raw: string): void
  exit(code: number | null): void
}

const ownerOnly = (stat: { uid: number; mode: number }): boolean =>
  process.platform === "win32" || (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0)

/**
 * Returns a per-session JSONL writer under `<tmp>/codex-multiuser-debug/` when the env var
 * is "1", otherwise null. The folder and file must be ours and owner-only, and are never
 * followed through a symlink (a shared temp folder can be pre-created by another user).
 * Failures to write are ignored (diagnostics must never break a turn).
 */
export function openStreamDebugLog(
  sessionID: string,
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = tmpdir(),
): StreamDebugLog | null {
  if (env[DEBUG_STREAM_ENV] !== "1") return null
  const dir = join(baseDir, "codex-multiuser-debug")
  const path = join(dir, `${sessionID.replace(/[^\w.-]+/g, "_")}.jsonl`)
  const write = (entry: Record<string, unknown>) => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const dirStat = lstatSync(dir)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !ownerOnly(dirStat)) return
      const fd = openSync(
        path,
        fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      )
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1 || !ownerOnly(stat)) return
        appendFileSync(fd, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
      } finally {
        closeSync(fd)
      }
    } catch {}
  }
  return {
    path,
    spawn(args) {
      write({ kind: "spawn", args: redactForDebug([...args]) })
    },
    line(raw) {
      let parsed: unknown = raw
      try {
        parsed = JSON.parse(raw)
      } catch {}
      write({ kind: "line", data: redactForDebug(parsed) })
    },
    sent(raw) {
      let parsed: unknown = raw
      try {
        parsed = JSON.parse(raw)
      } catch {}
      write({ kind: "sent", data: redactForDebug(parsed) })
    },
    exit(code) {
      write({ kind: "exit", code })
    },
  }
}
