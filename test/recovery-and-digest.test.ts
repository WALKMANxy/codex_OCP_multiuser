import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { buildHandoff, compactionDigest, promptHistory, sessionHistory, WAKE_TEXT } from "../src/handoff.js"
import { DEFAULT_PROFILE_ID, resolveEffectiveProfiles, resolvePluginDataDir, resolveRegistryPath } from "../src/registry.js"
import { ThreadStore } from "../src/thread-store.js"

test("files a crash left blank (empty or zero bytes) are written afresh", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "codex-blank-"))
  try {
    for (const blank of ["", "\0".repeat(64)]) {
      const registryPath = resolveRegistryPath({ homeDir })
      await mkdir(dirname(registryPath), { recursive: true })
      await writeFile(registryPath, blank)
      expect((await resolveEffectiveProfiles({ homeDir })).profiles.length).toBeGreaterThan(0)
      const folder = await resolvePluginDataDir({ homeDir }, DEFAULT_PROFILE_ID)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, "sessions.json"), blank)
      const store = new ThreadStore({ homeDir })
      expect(await store.get(DEFAULT_PROFILE_ID, "chat")).toBeUndefined()
      await store.set(DEFAULT_PROFILE_ID, "chat", { threadId: "t1" })
      expect(await store.get(DEFAULT_PROFILE_ID, "chat")).toEqual({ threadId: "t1" })
    }
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
})

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const reply = (text: string, local = false) => ({
  role: "assistant" as const, content: [{ type: "text" as const, text, ...(local ? { providerOptions: { codex: { codexLocal: true } } } : {}) }],
})
const checkpoint = (summary: string, recent = "") =>
  user(`<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation.\n\n<summary>\n${summary}\n</summary>\n\n<recent-context>\n${recent}\n</recent-context>\n</conversation-checkpoint>`)

test("a handoff gives Codex the messages OpenCode kept beside a checkpoint, and cuts the summary first", () => {
  const recent = "[User]: older question\n\n[Assistant]: older answer\n\n[User]: NEWEST REQUEST"
  const short = buildHandoff(promptHistory([checkpoint("what happened", recent), user("go on")]), "codex")!
  expect(short.text).toContain("what happened")
  expect(short.text).toContain("older answer")
  const long = buildHandoff(promptHistory([checkpoint("S".repeat(40_000), recent), user("go on")]), "codex")!
  expect(long.text.length).toBeLessThanOrEqual(16_100)
  expect(long.text).toContain("[Earlier conversation truncated]")
  expect(long.text).toEndWith("NEWEST REQUEST")
  // Too long by themselves: their end stays.
  const huge = buildHandoff(promptHistory([checkpoint("summary", `${"r".repeat(40_000)} NEWEST REQUEST`), user("go on")]), "codex")!
  expect(huge.text.length).toBeLessThanOrEqual(16_100)
  expect(huge.text).toEndWith("NEWEST REQUEST")
  expect(huge.text).toContain("[Conversation checkpoint]: summary")
  // Both too long: the summary keeps its start, 40% of the room.
  const both = buildHandoff(promptHistory([checkpoint("S".repeat(40_000), `${"r".repeat(40_000)} NEWEST REQUEST`), user("go on")]), "codex")!
  expect(both.text.length).toBeLessThanOrEqual(16_100)
  expect(both.text).toEndWith("NEWEST REQUEST")
  expect(both.text.match(/S{9,}/)![0].length).toBeGreaterThan(6_000)
  expect(both.text.match(/r{9,}/)![0].length).toBeGreaterThan(8_000)
  // From OpenCode's stored messages too.
  const stored = sessionHistory([{ type: "compaction", id: "c1", status: "completed", summary: "what happened", recent }])!
  expect(buildHandoff(stored, "codex")!.text).toContain("NEWEST REQUEST")
})

test("the digest states the objective, and later ones carry it over without nesting", () => {
  const first = compactionDigest([
    user("Build the importer"), reply("Started."), user("/btw how long?"), user(WAKE_TEXT), reply("Limit reached", true),
    ...Array.from({ length: 12 }, (_, i) => reply(`step ${i}`)), user("Now add tests"),
  ], { coveredByCodex: true })
  expect(first).toContain("## Objective\n- Build the importer\n")
  expect(first).toContain("### Active\n- Now add tests\n")
  expect(first).toContain("[Assistant]: step 0")
  expect(first).not.toContain("/btw")
  expect(first).not.toContain("Limit reached")
  const second = compactionDigest([checkpoint(first), reply("Tests added."), user("Document it")])
  expect(second).toContain("## Objective\n- Build the importer\n")
  expect(second).toContain("### Since the previous summary\n[Assistant]: Tests added.")
  expect(second.match(/## Objective/g)).toHaveLength(1)
  const third = compactionDigest([checkpoint(second), user("x".repeat(20_000)), user("Ship it")])
  expect(third).toContain("## Objective\n- Build the importer\n")
  expect(third.length).toBeLessThan(14_000)
  // A summary a model wrote is kept whole.
  expect(compactionDigest([checkpoint("## Decisions\n- use sqlite\n\n## Important Context\n- none"), user("go")])).toContain("- use sqlite")
  // As a model request, the last user message is OpenCode's own instruction.
  expect(compactionDigest([user("Fix it"), reply("Done"), user("Summarize this conversation")], { dropLastUser: true })).not.toContain("Summarize this")
})
