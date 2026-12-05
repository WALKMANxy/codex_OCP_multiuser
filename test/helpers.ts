import * as childProcess from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ResolvedCodexBinary } from "../src/codex-binary.js"

export const FAKE_SERVER = join(import.meta.dir, "fake-app-server.mjs")
const FAKE_PATH = process.platform === "win32" ? "C:\\fake\\codex.exe" : "/fake/codex"
export const FAKE_BINARY: ResolvedCodexBinary = { command: FAKE_PATH, kind: "native", resolvedPath: FAKE_PATH }

export interface FakeEnv {
  readonly dir: string
  readonly codexHome: string
  readonly logPath: string
  readonly spawnFn: typeof childProcess.spawn
  readonly env: NodeJS.ProcessEnv
  /** Every message the fake received, in order. */
  log(): any[]
  setScenario(scenario: unknown): void
}

/** A temp folder, a profile home and a spawn function that runs the fake app-server. */
export function makeFake(scenario: unknown = {}): FakeEnv {
  const dir = mkdtempSync(join(tmpdir(), "codex-mu-test-"))
  const codexHome = join(dir, "home", ".codex")
  mkdirSync(codexHome, { recursive: true })
  const logPath = join(dir, "fake.log")
  const scenarioPath = join(dir, "scenario.json")
  writeFileSync(scenarioPath, JSON.stringify(scenario))
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_SCENARIO: scenarioPath, FAKE_LOG: logPath }
  const spawnFn = ((_cmd: string, args: readonly string[], opts: childProcess.SpawnOptions) =>
    childProcess.spawn(process.execPath, [FAKE_SERVER, ...args], {
      ...opts,
      env: { ...opts.env, FAKE_SCENARIO: scenarioPath, FAKE_LOG: logPath },
    })) as unknown as typeof childProcess.spawn
  return {
    dir,
    codexHome,
    logPath,
    spawnFn,
    env,
    log: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    setScenario: (next) => writeFileSync(scenarioPath, JSON.stringify(next)),
  }
}

export async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((r) => setTimeout(r, 10))
  }
}
