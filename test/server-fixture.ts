import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AppServerClient, type AppServerClientOptions } from "../src/app-server-client.js"
import { DEFAULT_PROFILE_ID, type ProfileInfo } from "../src/registry.js"
import { ServerManager } from "../src/server-manager.js"

const fake = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url))

export async function serverFixture(scenario: unknown, idleMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), "codex-server-"))
  const profile: ProfileInfo = {
    id: DEFAULT_PROFILE_ID, name: "Codex", kind: "default", removable: false, codexHome: join(dir, ".codex"),
  }
  const scenarioPath = join(dir, "scenario.json")
  const logPath = join(dir, "rpc.jsonl")
  await writeFile(scenarioPath, JSON.stringify(scenario))
  const serverOptions = {
    cwd: dir,
    codexPath: process.execPath,
    idleMs,
    env: { ...process.env, FAKE_SCENARIO: scenarioPath, FAKE_LOG: logPath },
    createClient: (options: AppServerClientOptions) => new AppServerClient({
      ...options,
      spawnFn: (command, _args, spawnOptions) => spawn(command, [fake], spawnOptions),
    }),
  }
  const manager = new ServerManager(serverOptions)
  return {
    dir, profile, manager, serverOptions,
    log: async () => (await readFile(logPath, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line)),
    dispose: async () => {
      await manager.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
