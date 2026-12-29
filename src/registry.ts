import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { getEnvCaseInsensitive } from "./codex-binary.js"
import { windowsAccount } from "./private-fs.js"

/**
 * Profiles: the built-in default (the Codex home the desktop app and CLI use, `~/.codex` unless
 * `CODEX_HOME` says otherwise) is always first; extra accounts live in their own homes
 * (`~/.codex1`, `~/.codex-work`, ...). The registry file holds only extra profiles and settings;
 * plugin code never writes inside the default home (see AGENTS.md).
 */

export const REGISTRY_FILENAME = "codex-multiuser.json"
export const PLUGIN_DATA_DIRNAME = "codex-multiuser"
export const DEFAULT_PROFILE_ID = "codex-default"
export const DEFAULT_PROFILE_NAME = "Codex"

export const PROFILE_SLUG_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
export const PROFILE_SLUG_MIN_LENGTH = 2
export const PROFILE_SLUG_MAX_LENGTH = 48

export const RESERVED_PROFILE_SLUGS: ReadonlySet<string> = new Set([
  "codex",
  DEFAULT_PROFILE_ID,
  "codex-cli",
  "chatgpt",
  "claude",
  "claude-agent",
  "opencode",
  "anthropic",
  "openai",
  "google",
  "google-vertex",
  "github-copilot",
  "amazon-bedrock",
  "azure",
  "openrouter",
  "mistral",
  "gitlab",
])

export type ApprovalMode = "ask" | "auto" | "full-access" | "plan"
export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "auto", "full-access", "plan"]

export interface ChatDefaults {
  /** OpenCode tools (dynamic tools) for new chats. */
  readonly codeMode: boolean
  readonly mode: ApprovalMode
  /** Fast service tier for new chats. */
  readonly fast: boolean
  /** Remember the last pick in a chat as the new default. */
  readonly remember: boolean
}

export const SHIPPED_CHAT_DEFAULTS: ChatDefaults = { codeMode: true, mode: "auto", fast: false, remember: false }

export interface RegistryProfileEntry {
  readonly id: string
  readonly name?: string
  readonly codexHome: string
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface CodexMultiuserRegistry {
  readonly version: 1
  readonly profiles: readonly RegistryProfileEntry[]
  readonly disabledIds: readonly string[]
  readonly codexPath?: string
  readonly chatDefaults?: Partial<ChatDefaults>
}

export type ProfileKind = "default" | "config" | "custom" | "discovered"

export interface ProfileInfo {
  readonly id: string
  readonly name: string
  readonly codexHome: string
  readonly kind: ProfileKind
  /** Only extra profiles from the registry or discovery can be removed. */
  readonly removable: boolean
}

export interface ProfileOption {
  readonly id?: string
  readonly name?: string
  readonly codexHome: string
}

const LOCK_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 15_000
const LOCK_POLL_MS = 15
const WIN32_RENAME_RETRIES = 8
const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------------------------
// Paths

export function expandHomeDir(rawPath: string, home: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === "~") return resolve(home)
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return resolve(home, trimmed.slice(2))
  return resolve(trimmed)
}

/** `C:/Users/alice/.codex1` -> `~/.codex1` for storage. */
export function toPortablePath(absDir: string, homeDir: string): string {
  const rel = relative(resolve(homeDir), resolve(absDir))
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return `~/${rel.replace(/\\/g, "/")}`
  return resolve(absDir)
}

export interface PathOptions {
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly registryPath?: string
  readonly platform?: NodeJS.Platform
}

/**
 * The registry file. Precedence: explicit path, `OPENCODE_CONFIG_DIR`, absolute
 * `XDG_CONFIG_HOME/opencode`, `~/.config/opencode`. With `homeDir` but no `env` (tests), the host
 * variables are ignored.
 */
export function resolveRegistryPath(options: PathOptions = {}): string {
  const home = options.homeDir ? resolve(options.homeDir) : homedir()
  if (options.registryPath?.trim()) return expandHomeDir(options.registryPath, home)
  const env = options.env !== undefined ? options.env : options.homeDir !== undefined ? {} : process.env
  const configDir = getEnvCaseInsensitive(env, "OPENCODE_CONFIG_DIR")?.trim()
  if (configDir) return join(expandHomeDir(configDir, home), REGISTRY_FILENAME)
  const xdg = getEnvCaseInsensitive(env, "XDG_CONFIG_HOME")?.trim()
  if (xdg && isAbsolute(xdg)) return normalize(join(xdg, "opencode", REGISTRY_FILENAME))
  return join(home, ".config", "opencode", REGISTRY_FILENAME)
}

async function validatePluginDir(
  options: ResolveProfilesOptions,
  profileId: string,
  path: string,
  label: string,
): Promise<string> {
  if (profileId !== DEFAULT_PROFILE_ID && !validateProfileSlug(profileId).ok) throw new Error("Invalid profile ID")
  const registryPath = await checkedRegistryPath(options)
  const platform = options.platform ?? process.platform
  if (unsafeWindowsPath(path, platform)) throw new Error(`Invalid ${label.toLowerCase()} path`)
  const data = await canonical(path, platform)
  const effective = await resolveEffectiveProfiles({ ...options, registryPath })
  if (!effective.profiles.some((profile) => profile.id === profileId)) throw new Error("Unknown Codex profile")
  for (const home of [...protectedHomes(options), ...effective.profiles.map((profile) => profile.codexHome)]) {
    if (overlaps(data, await canonical(home, platform))) {
      throw new Error(`${label} cannot overlap a Codex home`)
    }
  }
  if (data !== keyPath(path, platform)) {
    throw new Error(`${label} cannot be redirected by a link`)
  }
  return path
}

/** Plugin-owned data for one profile (chat map, settings, models): never in a Codex home. */
export function resolvePluginDataDir(options: ResolveProfilesOptions, profileId: string): Promise<string> {
  return cachedPluginDir(options, `data|${profileId}`, async () => {
    const registryPath = await checkedRegistryPath(options)
    return validatePluginDir(options, profileId, join(dirname(registryPath), PLUGIN_DATA_DIRNAME, profileId), "Plugin data")
  })
}

const pluginDirCache = new WeakMap<object, Map<string, { stamp: string; dir: Promise<string> }>>()

/** The registry file's identity: any profile change rewrites it (atomic rename), changing the stamp. */
async function registryStamp(options: ResolveProfilesOptions): Promise<string> {
  const path = resolveRegistryPath(options)
  const info = await optionalStat(path, lstat).catch(() => undefined)
  return info ? `${path}|${info.ino}|${Math.trunc(info.mtimeMs)}|${info.size}` : `${path}|missing`
}

/**
 * Validating a plugin folder resolves every profile (registry read, discovery, realpaths). The
 * result is reused for the same options object until the registry file changes; failures are
 * never cached. Callers that build fresh options (profile removal) always validate again.
 */
async function cachedPluginDir(options: ResolveProfilesOptions, key: string, compute: () => Promise<string>): Promise<string> {
  let entries = pluginDirCache.get(options)
  if (!entries) pluginDirCache.set(options, entries = new Map())
  const stamp = await registryStamp(options)
  const hit = entries.get(key)
  if (hit && hit.stamp === stamp) return hit.dir
  const dir = compute()
  entries.set(key, { stamp, dir })
  dir.catch(() => { if (entries.get(key)?.dir === dir) entries.delete(key) })
  return dir
}

/**
 * Per-profile attachment staging directory. On Windows this lives under
 * `%LOCALAPPDATA%/opencode/codex-multiuser/<profileId>` (outside `%USERPROFILE%/.config`, which
 * Codex's elevated Windows sandbox excludes from read roots); other platforms reuse the plugin
 * data directory.
 */
export async function resolveAttachmentDataDir(options: ResolveProfilesOptions, profileId: string): Promise<string> {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") return resolvePluginDataDir(options, profileId)
  const home = options.homeDir ? resolve(options.homeDir) : homedir()
  const env = options.env !== undefined ? options.env : options.homeDir !== undefined ? {} : process.env
  const localAppData = getEnvCaseInsensitive(env, "LOCALAPPDATA")?.trim()
  const base = localAppData && isAbsolute(localAppData) ? normalize(localAppData) : join(home, "AppData", "Local")
  return cachedPluginDir(options, `attachments|${profileId}`,
    () => validatePluginDir(options, profileId, join(base, "opencode", PLUGIN_DATA_DIRNAME, profileId), "Attachment folder"))
}

/** The default Codex home: `CODEX_HOME` as the desktop app and CLI would see it, else `~/.codex`. */
export function resolveDefaultCodexHome(options: PathOptions = {}): string {
  const home = options.homeDir ? resolve(options.homeDir) : homedir()
  const env = options.env !== undefined ? options.env : options.homeDir !== undefined ? {} : process.env
  const fromEnv = getEnvCaseInsensitive(env, "CODEX_HOME")?.trim()
  if (fromEnv) return expandHomeDir(fromEnv, home)
  return join(home, ".codex")
}

/** Never a profile home, data or deletion target: also the real `~/.codex` when `homeDir` is overridden. */
function protectedHomes(options: PathOptions): string[] {
  return [...new Set([resolveDefaultCodexHome(options), join(options.homeDir ?? homedir(), ".codex"), join(homedir(), ".codex")])]
}

function unsafeWindowsPath(path: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && path.slice(parse(path).root.length).split(/[\\/]/).some((part) => /[. ]$|:/.test(part))
}

async function checkedRegistryPath(options: PathOptions): Promise<string> {
  const path = resolveRegistryPath(options)
  const platform = options.platform ?? process.platform
  if (unsafeWindowsPath(path, platform) || basename(path).toLowerCase() === "auth.json") throw new Error("Invalid registry path")
  const folder = await deepestRealPath(dirname(path))
  const checked = join(folder, basename(path))
  for (const home of protectedHomes(options)) {
    if (overlaps(keyPath(checked, platform), await canonical(home, platform))) throw new Error("Registry cannot overlap the default Codex home")
  }
  const info = await optionalStat(checked, lstat)
  if (info && !info.isFile()) throw new Error("Registry must be a regular file")
  return checked
}

/** `codex2` -> `~/.codex2`; `codex-work` -> `~/.codex-work`; `work` -> `~/.codex-work`. */
export function deriveProfileHome(id: string, homeDir: string): string {
  if (/^codex[1-9]\d*$/.test(id)) return join(homeDir, `.${id}`)
  if (id.startsWith("codex-")) return join(homeDir, `.${id}`)
  return join(homeDir, `.codex-${id}`)
}

export function formatProfileName(id: string): string {
  const match = /^codex([1-9]\d*)$/.exec(id)
  if (match) return `Codex ${match[1]}`
  if (id.startsWith("codex-")) {
    const rest = id.slice("codex-".length).replace(/-/g, " ")
    return `Codex ${rest.charAt(0).toUpperCase()}${rest.slice(1)}`
  }
  return id
}

/** "Work" -> `codex-work`; "Codex 2" -> `codex2`. */
export function suggestProfileSlug(displayName: string): string {
  const trimmed = displayName.trim()
  const numeric = /^codex[\s_-]*([1-9]\d*)$/i.exec(trimmed)
  if (numeric && numeric[1].length + 5 <= PROFILE_SLUG_MAX_LENGTH) return `codex${numeric[1]}`
  const normalized = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  let slug = !normalized || normalized === "codex" ? "codex-profile" : normalized.startsWith("codex-") ? normalized : `codex-${normalized}`
  if (slug.length > PROFILE_SLUG_MAX_LENGTH) slug = slug.slice(0, PROFILE_SLUG_MAX_LENGTH).replace(/-+$/g, "")
  if (RESERVED_PROFILE_SLUGS.has(slug)) slug = `${slug.slice(0, PROFILE_SLUG_MAX_LENGTH - 8).replace(/-+$/g, "")}-profile`
  return PROFILE_SLUG_REGEX.test(slug) ? slug : "codex-profile"
}

export function validateProfileSlug(rawId: string): { ok: true; id: string } | { ok: false; error: string } {
  const id = typeof rawId === "string" ? rawId.trim() : ""
  if (!id) return { ok: false, error: "Profile ID is required" }
  if (id.length < PROFILE_SLUG_MIN_LENGTH || id.length > PROFILE_SLUG_MAX_LENGTH) {
    return { ok: false, error: `Profile ID must be between ${PROFILE_SLUG_MIN_LENGTH} and ${PROFILE_SLUG_MAX_LENGTH} characters` }
  }
  if (RESERVED_PROFILE_SLUGS.has(id.toLowerCase())) return { ok: false, error: `Profile ID "${id}" is reserved` }
  if (!PROFILE_SLUG_REGEX.test(id)) {
    return { ok: false, error: "Profile ID must start with a lowercase letter and contain only a-z, 0-9 and single hyphens" }
  }
  if (/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id)) return { ok: false, error: "Profile ID is a reserved device name" }
  return { ok: true, id }
}

function caseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "darwin"
}

async function optionalStat(target: string, inspect = stat) {
  try {
    return await inspect(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

async function deepestRealPath(target: string): Promise<string> {
  const resolved = resolve(target)
  const pending: string[] = []
  let cursor = resolved
  let retried = false
  while (true) {
    try {
      const real = await realpath(cursor)
      return pending.length ? resolve(real, ...pending.reverse()) : real
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      if (await optionalStat(cursor, lstat)) {
        // There after all: another process has just made it, else it is a dangling link.
        if (retried) throw error
        retried = true
        continue
      }
      const parent = dirname(cursor)
      if (parent === cursor) return resolved
      pending.push(basename(cursor))
      cursor = parent
    }
  }
}

async function canonical(target: string, platform: NodeJS.Platform): Promise<string> {
  return keyPath(await deepestRealPath(target), platform)
}

function keyPath(real: string, platform: NodeJS.Platform): string {
  const root = parse(real).root
  const stripped = real.length > root.length ? real.replace(/[\\/]+$/, "") : real
  return caseInsensitive(platform) ? stripped.toLowerCase() : stripped
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  if (candidate === ancestor) return true
  if (ancestor === parse(ancestor).root || /^[a-z]:[\\/]?$/i.test(ancestor)) return candidate.startsWith(ancestor)
  return candidate.startsWith(`${ancestor}\\`) || candidate.startsWith(`${ancestor}/`)
}

function overlaps(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a)
}

export interface ValidateHomeOptions extends PathOptions {
  readonly homeDir: string
  readonly existing?: readonly { readonly id: string; readonly codexHome: string }[]
  readonly selfId?: string
}

/**
 * Checks an extra profile's home: not a root, not home or an ancestor of it, not temp, not the
 * OpenCode config folder, never overlapping the default Codex home or another profile.
 */
export async function validateProfileHome(rawDir: string, options: ValidateHomeOptions): Promise<{ ok: true; codexHome: string } | { ok: false; error: string }> {
  const trimmed = typeof rawDir === "string" ? rawDir.trim() : ""
  if (!trimmed) return { ok: false, error: "Profile folder is required" }
  const platform = options.platform ?? process.platform
  const home = resolve(options.homeDir)
  const expanded = expandHomeDir(trimmed, home)
  if (unsafeWindowsPath(expanded, platform)) return { ok: false, error: "Invalid profile folder path" }
  if (expanded === parse(expanded).root || expanded.replace(/[\\/]+$/, "") === parse(expanded).root.replace(/[\\/]+$/, "")) {
    return { ok: false, error: "Profile folder cannot be a filesystem root" }
  }
  try {
    const target = await canonical(expanded, platform)
    if (isSameOrInside(await canonical(home, platform), target)) return { ok: false, error: "Profile folder cannot be or contain your home folder" }
    if (isSameOrInside(await canonical(tmpdir(), platform), target)) return { ok: false, error: "Profile folder cannot be or contain the temp folder" }
    for (const protectedHome of protectedHomes(options)) {
      if (overlaps(target, await canonical(protectedHome, platform))) {
        return { ok: false, error: "Profile folder cannot use or overlap the default Codex home" }
      }
    }
    if (overlaps(target, await canonical(dirname(resolveRegistryPath(options)), platform))) {
      return { ok: false, error: "Profile folder cannot overlap the OpenCode config folder" }
    }
    const info = await optionalStat(expanded)
    if (info && !info.isDirectory()) return { ok: false, error: `Profile path exists and is not a folder: ${expanded}` }
    for (const other of options.existing ?? []) {
      if (options.selfId && other.id === options.selfId) continue
      if (overlaps(target, await canonical(expandHomeDir(other.codexHome, home), platform))) {
        return { ok: false, error: `Profile folder overlaps profile "${other.id}"` }
      }
    }
  } catch (error) {
    return { ok: false, error: `Cannot inspect ${expanded}: ${(error as Error).message}` }
  }
  return { ok: true, codexHome: expanded }
}

// ---------------------------------------------------------------------------------------------
// Registry file

export function emptyRegistry(): CodexMultiuserRegistry {
  return { version: 1, profiles: [], disabledIds: [] }
}

function normalizeChatDefaults(raw: unknown): Partial<ChatDefaults> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const out: { -readonly [K in keyof ChatDefaults]?: ChatDefaults[K] } = {}
  if (typeof r.codeMode === "boolean") out.codeMode = r.codeMode
  if (typeof r.mode === "string" && (APPROVAL_MODES as readonly string[]).includes(r.mode)) out.mode = r.mode as ApprovalMode
  if (typeof r.fast === "boolean") out.fast = r.fast
  if (typeof r.remember === "boolean") out.remember = r.remember
  return Object.keys(out).length ? out : undefined
}

export function resolveChatDefaults(registry: Pick<CodexMultiuserRegistry, "chatDefaults">): ChatDefaults {
  return { ...SHIPPED_CHAT_DEFAULTS, ...(normalizeChatDefaults(registry.chatDefaults) ?? {}) }
}

export function normalizeRegistry(raw: unknown): CodexMultiuserRegistry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid codex-multiuser registry: expected a JSON object")
  const obj = raw as Record<string, unknown>
  if (obj.version !== undefined && obj.version !== 1) throw new Error(`Unsupported codex-multiuser registry version: ${String(obj.version)}`)
  const profiles: RegistryProfileEntry[] = []
  const seen = new Set<string>()
  for (const item of Array.isArray(obj.profiles) ? obj.profiles : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    const codexHome = typeof rec.codexHome === "string" ? rec.codexHome.trim() : ""
    if (!id || !codexHome || seen.has(id)) continue
    seen.add(id)
    profiles.push({
      id,
      ...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : {}),
      codexHome,
      ...(typeof rec.createdAt === "string" ? { createdAt: rec.createdAt } : {}),
      ...(typeof rec.updatedAt === "string" ? { updatedAt: rec.updatedAt } : {}),
    })
  }
  const disabledIds = [...new Set((Array.isArray(obj.disabledIds) ? obj.disabledIds : []).filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim()))]
  const chatDefaults = normalizeChatDefaults(obj.chatDefaults)
  return {
    version: 1,
    profiles,
    disabledIds,
    ...(typeof obj.codexPath === "string" && obj.codexPath.trim() ? { codexPath: obj.codexPath.trim() } : {}),
    ...(chatDefaults ? { chatDefaults } : {}),
  }
}

/**
 * True for a file with nothing in it but whitespace or zero bytes: what an empty file, or one
 * whose data a crash or power cut never wrote to disk, reads as. There's nothing in it left to keep.
 */
export function isBlankFileText(text: string): boolean {
  return /^[\s\0]*$/.test(text)
}

/** Reads the registry; a missing or empty file is an empty registry, bad JSON throws. */
async function readRegistry(registryPath: string): Promise<CodexMultiuserRegistry> {
  let text: string
  try {
    text = await readFile(registryPath, "utf8")
  } catch (err: any) {
    if (err?.code === "ENOENT") return emptyRegistry()
    throw err
  }
  if (isBlankFileText(text)) return emptyRegistry()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new Error(`Malformed JSON in ${resolve(registryPath)}: ${(err as Error).message}`)
  }
  return normalizeRegistry(parsed)
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** O_EXCL serializes mutations across processes without blocking while waiting. */
export async function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const lockPath = `${path}.lock`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    let lock
    try {
      lock = await open(lockPath, "wx", 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const info = await optionalStat(lockPath, lstat)
      if (info && !info.isFile()) throw new Error("Lock must be a regular file")
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        try {
          const pid = Number(await readFile(lockPath, "utf8"))
          const current = await lstat(lockPath)
          if (!pidAlive(pid) && current.ino === info.ino && current.mtimeMs === info.mtimeMs) {
            await unlink(lockPath)
            continue
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock: ${lockPath}`)
      await sleep(LOCK_POLL_MS)
      continue
    }
    try {
      await lock.writeFile(`${process.pid}\n`)
      return await fn()
    } finally {
      await lock.close()
      await unlink(lockPath)
    }
  }
}

export async function writePrivateJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmpPath = `${path}.${randomUUID()}.tmp`
  const file = await open(tmpPath, "wx", 0o600)
  try {
    try {
      await file.writeFile(`${JSON.stringify(data, null, 2)}\n`)
      await file.sync()
    } finally {
      await file.close()
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmpPath, path)
        break
      } catch (err: any) {
        const retryable = process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES")
        if (!retryable || attempt >= WIN32_RENAME_RETRIES) throw err
        await sleep(15 * (attempt + 1))
      }
    }
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

/** Read-modify-write under the lock; returns what the mutator returned. */
export async function mutateRegistry<T>(
  options: PathOptions,
  mutate: (registry: CodexMultiuserRegistry) => Promise<{ next?: CodexMultiuserRegistry; result: T }> | { next?: CodexMultiuserRegistry; result: T },
): Promise<T> {
  const registryPath = await checkedRegistryPath(options)
  return withFileLock(registryPath, async () => {
    await checkedRegistryPath({ ...options, registryPath })
    const { next, result } = await mutate(await readRegistry(registryPath))
    if (next) await writePrivateJson(registryPath, normalizeRegistry(next))
    return result
  })
}

/** Updates the defaults for new chats under the lock; returns the effective defaults. */
export async function updateChatDefaults(
  paths: PathOptions,
  patch: Partial<ChatDefaults>,
  options: { readonly onlyIfRemember?: boolean } = {},
): Promise<ChatDefaults> {
  const clean = normalizeChatDefaults(patch) ?? {}
  return mutateRegistry(paths, (registry) => {
    const current = resolveChatDefaults(registry)
    if (options.onlyIfRemember && !current.remember) return { result: current }
    const chatDefaults = { ...(registry.chatDefaults ?? {}), ...clean }
    return { next: { ...registry, chatDefaults }, result: resolveChatDefaults({ chatDefaults }) }
  })
}

// ---------------------------------------------------------------------------------------------
// Effective profiles

export interface ResolveProfilesOptions extends PathOptions {
  /** `options.profiles` from opencode.json(c): fixed, not removable. */
  readonly optionProfiles?: readonly ProfileOption[]
}

export interface EffectiveProfiles {
  readonly registryPath: string
  readonly registry: CodexMultiuserRegistry
  readonly profiles: readonly ProfileInfo[]
  /** Entries that were skipped, with the reason (shown in the Manage window). */
  readonly rejected: readonly { readonly id: string; readonly error: string }[]
}

/**
 * The default profile first (always, even before its home exists: onboarding signs in there),
 * then option profiles, registry profiles and discovered `~/.codexN` folders.
 */
export async function resolveEffectiveProfiles(options: ResolveProfilesOptions = {}): Promise<EffectiveProfiles> {
  const homeDir = options.homeDir ? resolve(options.homeDir) : homedir()
  options = { ...options, env: options.env ?? (options.homeDir === undefined ? process.env : {}), homeDir }
  const registryPath = await checkedRegistryPath(options)
  const registry = await readRegistry(registryPath)
  const profiles: ProfileInfo[] = [
    { id: DEFAULT_PROFILE_ID, name: DEFAULT_PROFILE_NAME, codexHome: resolveDefaultCodexHome({ ...options, homeDir }), kind: "default", removable: false },
  ]
  const rejected: { id: string; error: string }[] = []
  const accept = async (id: string, name: string | undefined, rawHome: string, kind: ProfileKind) => {
    const slug = validateProfileSlug(id)
    if (!slug.ok) return void rejected.push({ id, error: slug.error })
    if (profiles.some((p) => p.id === id)) return
    const home = await validateProfileHome(rawHome, { ...options, homeDir, registryPath, existing: profiles })
    if (!home.ok) return void rejected.push({ id, error: home.error })
    profiles.push({ id, name: name || formatProfileName(id), codexHome: home.codexHome, kind, removable: kind === "custom" || kind === "discovered" })
  }
  for (const opt of options.optionProfiles ?? []) {
    const id = opt.id?.trim() || suggestProfileSlug(opt.name ?? "")
    await accept(id, opt.name, opt.codexHome, "config")
  }
  for (const entry of registry.profiles) {
    if (registry.disabledIds.includes(entry.id)) continue
    await accept(entry.id, entry.name, entry.codexHome, "custom")
  }
  for (const id of await discoverNumberedHomes(homeDir)) {
    if (registry.disabledIds.includes(id)) continue
    await accept(id, undefined, join(homeDir, `.${id}`), "discovered")
  }
  return { registryPath, registry, profiles, rejected }
}

/** `codex1`, `codex2`, ... for existing `~/.codexN` folders. */
export async function discoverNumberedHomes(homeDir: string): Promise<string[]> {
  try {
    const entries = await readdir(homeDir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory())
      .map((entry) => /^\.(codex[1-9]\d*)$/.exec(entry.name)?.[1])
      .filter((id): id is string => !!id)
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

export interface AddProfileInput extends PathOptions {
  readonly homeDir: string
  readonly name?: string
  readonly id?: string
  readonly codexHome?: string
  readonly optionProfiles?: readonly ProfileOption[]
}

/** Adds an extra profile (never the default) and creates its home folder, owner-only. */
export async function addProfileToRegistry(input: AddProfileInput): Promise<ProfileInfo> {
  const registryPath = resolveRegistryPath(input)
  return mutateRegistry(input, async (registry) => {
    const effective = await resolveEffectiveProfiles({ ...input, registryPath })
    const taken = new Set([...effective.profiles, ...registry.profiles].map((p) => p.id))
    let id = input.id?.trim()
    if (!id) {
      if (input.name?.trim()) id = suggestProfileSlug(input.name)
      else {
        let n = 1
        while (taken.has(`codex${n}`) || await optionalStat(join(input.homeDir, `.codex${n}`), lstat)) n++
        id = `codex${n}`
      }
    }
    const slug = validateProfileSlug(id)
    if (!slug.ok) throw new Error(slug.error)
    if (taken.has(id)) throw new Error(`Profile "${id}" already exists`)
    const home = await validateProfileHome(input.codexHome ?? deriveProfileHome(id, input.homeDir), {
      ...input,
      registryPath,
      existing: [...effective.profiles, ...registry.profiles],
    })
    if (!home.ok) throw new Error(home.error)
    const created = await mkdir(home.codexHome, { recursive: true, mode: 0o700 })
    if (created && process.platform === "win32" && !isSameOrInside(
      await canonical(home.codexHome, "win32"), await canonical(homedir(), "win32"),
    )) {
      const user = windowsAccount()
      if (user) await execFileAsync("icacls", [home.codexHome, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], {
        windowsHide: true, timeout: 10_000,
      }).catch(() => {})
    }
    const now = new Date().toISOString()
    const name = input.name?.trim() || formatProfileName(id)
    const entry: RegistryProfileEntry = { id, name, codexHome: toPortablePath(home.codexHome, input.homeDir), createdAt: now, updatedAt: now }
    return {
      next: { ...registry, profiles: [...registry.profiles, entry], disabledIds: registry.disabledIds.filter((d) => d !== id) },
      result: { id, name, codexHome: home.codexHome, kind: "custom" as const, removable: true },
    }
  })
}

export interface RemoveProfileInput extends PathOptions {
  readonly homeDir: string
  readonly id: string
  /** Also delete the profile's home folder (opt-in). */
  readonly deleteHome?: boolean
  readonly optionProfiles?: readonly ProfileOption[]
}

/**
 * A removed profile's folders are deleted right after its Codex process stops; on Windows a file
 * can stay locked for a moment (the exiting process, antivirus, indexing), so rm retries briefly.
 */
const REMOVE_RETRYING = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const

/** Removes an extra profile. The default profile and option profiles can't be removed. */
export async function removeProfileFromRegistry(input: RemoveProfileInput): Promise<{ removed: ProfileInfo; deletedHome: boolean }> {
  if (input.id === DEFAULT_PROFILE_ID) throw new Error("The default Codex profile can't be removed")
  const registryPath = resolveRegistryPath(input)
  return mutateRegistry(input, async (registry) => {
    const effective = await resolveEffectiveProfiles({ ...input, registryPath })
    const profile = effective.profiles.find((p) => p.id === input.id)
    if (!profile) throw new Error(`Profile "${input.id}" not found`)
    if (!profile.removable) throw new Error(`Profile "${input.id}" comes from the OpenCode config and can't be removed here`)
    const dataDir = await resolvePluginDataDir({ ...input, registryPath }, profile.id)
    const attachmentDir = await resolveAttachmentDataDir({ ...input, registryPath }, profile.id)
    let deletedHome = false
    if (input.deleteHome) {
      const check = await validateProfileHome(profile.codexHome, {
        ...input,
        registryPath,
        existing: [...effective.profiles, ...registry.profiles],
        selfId: profile.id,
      })
      if (!check.ok) throw new Error(`Refusing to delete ${profile.codexHome}: ${check.error}`)
      const platform = input.platform ?? process.platform
      const lexical = caseInsensitive(platform) ? check.codexHome.toLowerCase() : check.codexHome
      if (await canonical(check.codexHome, platform) !== lexical) {
        throw new Error(`Refusing to delete a linked folder: ${check.codexHome}`)
      }
      await rm(check.codexHome, REMOVE_RETRYING)
      deletedHome = true
    }
    await rm(dataDir, REMOVE_RETRYING)
    if (attachmentDir !== dataDir) await rm(attachmentDir, REMOVE_RETRYING)
    const profiles = registry.profiles.filter((p) => p.id !== input.id)
    // A discovered ~/.codexN that stays on disk would come back: remember it as disabled.
    const disabledIds = !deletedHome ? [...new Set([...registry.disabledIds, input.id])] : registry.disabledIds
    return { next: { ...registry, profiles, disabledIds }, result: { removed: profile, deletedHome } }
  })
}

/**
 * The provider's name in OpenCode's model picker: the profile's name with the family in front
 * ("Claude · work"), so profiles of different plugins with the same name stay apart. A name that
 * already says the family ("claude1", "Work Claude") is shown as it is.
 */
export function providerDisplayName(family: string, profileName: string): string {
  const name = profileName.trim()
  if (!name) return family
  return new RegExp(`\\b${family}`, "i").test(name) ? name : `${family} · ${name}`
}
