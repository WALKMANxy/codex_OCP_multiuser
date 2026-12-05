import { expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import {
  DEFAULT_PROFILE_ID,
  addProfileToRegistry,
  removeProfileFromRegistry,
  resolveEffectiveProfiles,
  resolvePluginDataDir,
  updateChatDefaults,
  validateProfileHome,
} from "../src/registry.js"

async function fixture(fn: (homeDir: string) => Promise<void>) {
  const homeDir = await mkdtemp(join(tmpdir(), "codex-registry-"))
  try {
    await fn(homeDir)
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
}

test("the built-in onboarding profile is first and does not create its home", () => fixture(async (homeDir) => {
  await mkdir(join(homeDir, ".codex2"))
  const { profiles } = await resolveEffectiveProfiles({ homeDir })
  expect(profiles.map((profile) => profile.id)).toEqual([DEFAULT_PROFILE_ID, "codex2"])
  expect(await readdir(homeDir)).toEqual([".codex2"])
  const override = join(homeDir, "shared")
  expect((await resolveEffectiveProfiles({ homeDir, env: { CODEX_HOME: override } })).profiles[0].codexHome).toBe(override)
}))

test("concurrent registry mutations preserve both profile additions", () => fixture(async (homeDir) => {
  await Promise.all([addProfileToRegistry({ homeDir }), addProfileToRegistry({ homeDir })])
  const { registry, profiles } = await resolveEffectiveProfiles({ homeDir })
  expect(profiles.map((p) => p.id)).toEqual([DEFAULT_PROFILE_ID, "codex1", "codex2"])
  expect(registry.profiles.map((p) => p.codexHome)).toEqual(["~/.codex1", "~/.codex2"])
  await removeProfileFromRegistry({ homeDir, id: "codex1" })
  expect((await resolveEffectiveProfiles({ homeDir })).profiles.map((p) => p.id)).toEqual([DEFAULT_PROFILE_ID, "codex2"])
  expect(await readdir(join(homeDir, ".codex1"))).toEqual([])
  await removeProfileFromRegistry({ homeDir, id: "codex2", deleteHome: true })
  expect(await readdir(homeDir)).not.toContain(".codex2")
}))

test("registry mutations are serialized across processes", () => fixture(async (homeDir) => {
  const file = new URL("../src/registry.ts", import.meta.url).href
  const run = promisify(execFile)
  await Promise.all(["work", "personal"].map((id) => run(process.execPath, ["-e", `
    const { addProfileToRegistry } = await import(${JSON.stringify(file)})
    await addProfileToRegistry({ homeDir: process.env.TEST_HOME, id: ${JSON.stringify(id)} })
  `], { env: { ...process.env, TEST_HOME: homeDir } })))
  const { profiles } = await resolveEffectiveProfiles({ homeDir })
  expect(profiles.map((profile) => profile.id).sort()).toEqual([DEFAULT_PROFILE_ID, "personal", "work"])
}))

test("registry and profile guards protect the default home through aliases", () => fixture(async (homeDir) => {
  const codexHome = join(homeDir, ".codex")
  const alias = join(homeDir, "alias")
  await mkdir(codexHome)
  await symlink(codexHome, alias, "junction")
  await expect(addProfileToRegistry({ homeDir, id: "work", codexHome: join(alias, "child") })).rejects.toThrow("default Codex home")
  await expect(addProfileToRegistry({ homeDir, id: "../bad" })).rejects.toThrow("Profile ID")
  await expect(addProfileToRegistry({ homeDir, id: "codex-default" })).rejects.toThrow("reserved")
  await expect(removeProfileFromRegistry({ homeDir, id: DEFAULT_PROFILE_ID, deleteHome: true })).rejects.toThrow("can't be removed")
  await expect(updateChatDefaults({ homeDir, registryPath: join(alias, "registry.json") }, { fast: true })).rejects.toThrow("default Codex home")
  const missingHome = join(homeDir, "missing")
  await expect(updateChatDefaults({ homeDir: missingHome, registryPath: join(missingHome, ".codex") }, { fast: true })).rejects.toThrow("default Codex home")
  const registry = await resolveEffectiveProfiles({ homeDir })
  const data = await resolvePluginDataDir({ homeDir }, DEFAULT_PROFILE_ID)
  expect(data).toBe(join(registry.registryPath, "..", "codex-multiuser", DEFAULT_PROFILE_ID))
  await symlink(codexHome, join(data, ".."), "junction")
  await expect(resolvePluginDataDir({ homeDir }, DEFAULT_PROFILE_ID)).rejects.toThrow("Codex home")
  expect(await readdir(codexHome)).toEqual([])
}))

test("the real ~/.codex stays protected when the plugin's homeDir is overridden", () => fixture(async (homeDir) => {
  // Path checks only (realpath of the folder); nothing inside ~/.codex is read or written.
  const real = join(homedir(), ".codex")
  const result = await validateProfileHome(real, { homeDir, env: {} })
  expect(result).toMatchObject({ ok: false })
  expect(await validateProfileHome(join(real, "nested"), { homeDir, env: {} })).toMatchObject({ ok: false })
}))

test("plugin folders are resolved once per registry change", () => fixture(async (homeDir) => {
  const paths = { homeDir, env: {} }
  await addProfileToRegistry({ ...paths, id: "codex-work" })
  const first = await resolvePluginDataDir(paths, "codex-work")
  const registryPath = join(homeDir, ".config", "opencode", "codex-multiuser.json")
  const before = await stat(registryPath)
  const text = await readFile(registryPath, "utf8")
  // Same size and timestamps, unreadable content: only a cached result can still answer.
  await writeFile(registryPath, "x".repeat(Buffer.byteLength(text)))
  await utimes(registryPath, before.atimeMs / 1000, before.mtimeMs / 1000)
  expect(await resolvePluginDataDir(paths, "codex-work")).toBe(first)
  // A real change (new content and timestamp) is validated again.
  await writeFile(registryPath, JSON.stringify({ version: 1, profiles: [], disabledIds: ["codex-work"] }))
  await expect(resolvePluginDataDir(paths, "codex-work")).rejects.toThrow("Unknown Codex profile")
}))
