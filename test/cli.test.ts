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
