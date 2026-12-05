import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCli } from "../src/cli.js"

test("CLI lists and manages profiles with distinct usage and operation exit codes", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "codex-cli-"))
  const output: string[] = []
  const run = (args: string[]) => runCli(args, { out: (s) => output.push(s), err: () => {} }, { homeDir, env: {} })
  try {
    expect(await run(["remove"])).toBe(2)
    expect(await run(["remove", "codex-default"])).toBe(1)
    expect(await run(["logout"])).toBe(2)
    expect(await run(["add", "Work"])).toBe(0)
    output.length = 0
    expect(await run(["list"])).toBe(0)
    expect(output.map((line) => line.split("\t")[0])).toEqual(["codex-default", "codex-work"])
    expect(await run(["remove", "codex-work"])).toBe(0)
  } finally {
    await rm(homeDir, { recursive: true, force: true })
  }
})

test("status --usage prints the tracker's rate limits, free resets shown only", async () => {
  const { mkdir } = await import("node:fs/promises")
  const { serverFixture } = await import("./server-fixture.js")
  const limits = {
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null },
    credits: null, planType: "plus", rateLimitReachedType: null,
  }
  const fixture = await serverFixture({
    handlers: { "account/rateLimits/read": { result: { rateLimits: limits, rateLimitResetCredits: { availableCount: 2 } } } },
  })
  const output: string[] = []
  try {
    await mkdir(fixture.profile.codexHome)
    const code = await runCli(["status", "--usage"], { out: (s) => output.push(s), err: (s) => output.push(`ERR ${s}`) },
      { homeDir: fixture.dir, env: {} }, fixture.serverOptions)
    expect(code).toBe(0)
    expect(output).toEqual([
      "Signed in (chatgpt)", "Plan: plus", "5 h: 12% used", "Weekly: 40% used",
      "Free resets available: 2 (never used automatically)",
    ])
    const log = await fixture.log()
    expect(log.filter((m) => m.method === "account/rateLimits/read")).toHaveLength(1)
    expect(log.some((m) => String(m.method).includes("rateLimitResetCredit"))).toBe(false)
  } finally {
    await fixture.dispose()
  }
})

test("status --usage exits non-zero when the rate-limit read fails", async () => {
  const { mkdir } = await import("node:fs/promises")
  const { serverFixture } = await import("./server-fixture.js")
  const fixture = await serverFixture({
    handlers: { "account/rateLimits/read": { error: { code: -32000, message: "rate limits unavailable" } } },
  })
  const output: string[] = []
  try {
    await mkdir(fixture.profile.codexHome)
    const code = await runCli(["status", "--usage"], { out: (s) => output.push(s), err: (s) => output.push(`ERR ${s}`) },
      { homeDir: fixture.dir, env: {} }, fixture.serverOptions)
    expect(code).toBe(1)
    expect(output[0]).toBe("Signed in (chatgpt)")
    expect(output[1]).toMatch(/^ERR Rate limits: .*unavailable/)
  } finally {
    await fixture.dispose()
  }
})
