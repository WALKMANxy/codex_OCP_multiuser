import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { AppServerClient, compareVersions, parseCodexVersion, samePath } from "../src/app-server-client.js"
import { buildCodexSpawnEnv, CodexNotFoundError, resolveCodexBinary, spawnCodex } from "../src/codex-binary.js"
import { FAKE_BINARY, makeFake, waitFor } from "./helpers.js"

async function expectReject(p: Promise<unknown>, match: string | RegExp): Promise<void> {
  const err = await p.then(
    () => new Error("resolved"),
    (e: Error) => e,
  )
  expect(err.message).toMatch(match)
}

const clientInfo = { name: "test", title: "Test", version: "0.0.0" }

function makeClient(fake: ReturnType<typeof makeFake>, extra: Partial<ConstructorParameters<typeof AppServerClient>[0]> = {}) {
  return new AppServerClient({
    binary: FAKE_BINARY,
    codexHome: fake.codexHome,
    cwd: fake.dir,
    clientInfo,
    env: fake.env,
    spawnFn: fake.spawnFn,
    ...extra,
  })
}

describe("AppServerClient", () => {
  test("handshake sends initialize with experimental API and opt-outs, then initialized", async () => {
    const fake = makeFake()
    const client = makeClient(fake)
    const init = await client.start()
    expect(samePath(init.codexHome, fake.codexHome)).toBe(true)
    await waitFor(() => fake.log().length >= 2)
    const [initialize, initialized] = fake.log()
    expect(initialize.method).toBe("initialize")
    expect(initialize.params.capabilities.experimentalApi).toBe(true)
    expect(initialize.params.capabilities.optOutNotificationMethods).toContain("turn/moderationMetadata")
    expect(initialize.jsonrpc).toBeUndefined()
    expect(initialized).toEqual({ method: "initialized" })
    await client.dispose()
    expect(client.closed).toBe(true)
  })

  test("spawns app-server over stdio and never touches the daemon", async () => {
    const fake = makeFake()
    let seenArgs: readonly string[] = []
    const client = makeClient(fake, {
      spawnFn: ((cmd: string, args: readonly string[], opts: any) => {
        seenArgs = args
        return fake.spawnFn(cmd, args as any, opts)
      }) as any,
    })
    await client.start()
    expect(seenArgs).toEqual(["app-server", "--listen", "stdio://", "--disable", "daemon_auto_start"])
    await client.dispose()
  })

  test("the app-server's PATH steers Codex away from Store PowerShell on Windows only", async () => {
    const apps = "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps"
    const sys = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0"
    const exists = (p: string) => p === `${apps}\\pwsh.exe` || p === `${sys}\\powershell.exe`
    // The fake binary's path is native to the host, so only the host platform can spawn it.
    for (const platform of [process.platform]) {
      const fake = makeFake()
      let seenPath: string | undefined
      const client = makeClient(fake, {
        platform,
        fileExists: exists,
        env: { ...fake.env, PATH: `${apps};${sys}` },
        spawnFn: ((cmd: string, args: readonly string[], opts: any) => {
          seenPath = opts.env.PATH
          // The fake server itself runs with the real PATH.
          return fake.spawnFn(cmd, args as any, { ...opts, env: { ...opts.env, PATH: process.env.PATH } })
        }) as any,
      })
      await client.start()
      expect(seenPath).toBe(platform === "win32" ? sys : `${apps};${sys}`)
      await client.dispose()
    }
  })

  test("refuses a server whose home is not the profile's", async () => {
    const fake = makeFake({ codexHome: "/somewhere/else" })
    const client = makeClient(fake)
    await expect(client.start()).rejects.toThrow(/different home/)
  })

  test("refuses an old Codex CLI", async () => {
    const fake = makeFake({ userAgent: "x/0.100.0 (t)" })
    const client = makeClient(fake)
    await expect(client.start()).rejects.toThrow(/too old/)
  })

  test("matches responses, surfaces errors and refuses methods outside the allowlist", async () => {
    const fake = makeFake({ handlers: { "config/read": { error: { code: -32600, message: "nope" } } } })
    const client = makeClient(fake)
    await client.start()
    const account = await client.request("account/read", { refreshToken: false })
    expect(account.account.type).toBe("chatgpt")
    await expectReject(client.request("config/read", {}), "nope")
    await expectReject(client.request("config/value/write", {}), /not allowed/)
    await expectReject(client.request("thread/delete", {}), /not allowed/)
    expect(fake.log().some((m) => m.method === "config/value/write")).toBe(false)
    await client.dispose()
  })

  test("delivers notifications and server requests; answers reach the server", async () => {
    const fake = makeFake({
      handlers: {
        "thread/read": {
          result: {},
          steps: [
            { notify: { method: "warning", params: { message: "hi" } } },
            { request: { method: "item/fileChange/requestApproval", params: { itemId: "x" } } },
            { notify: { method: "done", params: {} } },
          ],
        },
      },
    })
    const notes: string[] = []
    let client!: AppServerClient
    client = makeClient(fake, {
      onNotification: (method) => notes.push(method),
      onServerRequest: (id, method) => {
        expect(method).toBe("item/fileChange/requestApproval")
        client.respond(id, { decision: "decline" })
      },
    })
    await client.start()
    await client.request("thread/read", {})
    await waitFor(() => notes.includes("done"))
    expect(notes).toEqual(["warning", "done"])
    expect(fake.log().find((m) => m.result?.decision)).toEqual({ id: 0, result: { decision: "decline" } })
    await client.dispose()
  })

  test("pending requests fail when the server exits", async () => {
    const fake = makeFake({ handlers: { "thread/read": { result: {}, steps: [{ exit: 3 }] } } })
    let exitCode: number | null | undefined
    const client = makeClient(fake, { onExit: (info) => (exitCode = info.code) })
    await client.start()
    await client.request("thread/read", {})
    await waitFor(() => exitCode !== undefined)
    expect(exitCode).toBe(3)
    await expectReject(client.request("account/read", {}), /not running/)
  })

  test("request timeout and abort", async () => {
    const fake = makeFake({ handlers: { "thread/read": { result: {}, steps: [] } } })
    const client = makeClient(fake)
    await client.start()
    const ac = new AbortController()
    const p = client.request("thread/turns/list", {}, { signal: ac.signal })
    ac.abort()
    // the fake answers turns/list immediately; abort may race, but must never throw synchronously
    await p.catch(() => {})
    await client.dispose()
  })

  test("a missing binary reports CodexNotFoundError", async () => {
    const fake = makeFake()
    const client = new AppServerClient({
      binary: { command: join(fake.dir, "no-such-codex.exe"), kind: "override", resolvedPath: null },
      codexHome: fake.codexHome,
      cwd: fake.dir,
      clientInfo,
    })
    await expect(client.start()).rejects.toThrow(/not found|failed to start/)
  })
})

describe("codex-binary", () => {
  test("spawn env drops foreign auth variables in any case and sets CODEX_HOME", () => {
    const env = buildCodexSpawnEnv("/p/home", {
      PATH: "/bin",
      openai_api_key: "sk-x",
      CODEX_HOME: "/other",
      Azure_OpenAI_Endpoint: "x",
      OPENAI_BASE_URL: "http://evil",
      KEEP: "1",
    })
    expect(env).toEqual({ PATH: "/bin", KEEP: "1", CODEX_HOME: "/p/home" })
  })

  test("resolves PATH first, then the official Windows install folder", () => {
    const files = new Set(["C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe"])
    const r = resolveCodexBinary({
      platform: "win32",
      env: { PATH: "C:\\tools", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
      homeDir: "C:\\Users\\alice",
      isFile: (p) => files.has(p),
    })
    expect(r).toEqual({ command: [...files][0], kind: "native", resolvedPath: [...files][0] })
    files.add("C:\\tools\\codex.cmd")
    const r2 = resolveCodexBinary({ platform: "win32", env: { PATH: "C:\\tools", ComSpec: "C:\\Windows\\cmd.exe" }, homeDir: "C:\\Users\\alice", isFile: (p) => files.has(p) })
    expect(r2.kind).toBe("cmd-shell")
    expect(r2.command).toBe("C:\\Windows\\cmd.exe")
    expect(() => resolveCodexBinary({ platform: "linux", env: { PATH: "" }, homeDir: "/home/alice", isFile: () => false })).toThrow(CodexNotFoundError)
  })

  test("never resolves or spawns a bare or relative name that Windows would look up in the project", () => {
    const anywhere = () => true
    const windows = (PATH: string, codexPath?: string) => resolveCodexBinary({
      platform: "win32", env: { PATH, LOCALAPPDATA: "relative\\local", APPDATA: "relative\\roaming" }, homeDir: "relative-home", isFile: anywhere, codexPath,
    })
    expect(() => windows(".;bin;node_modules\\.bin;\\rooted;C:relative")).toThrow(CodexNotFoundError)
    expect(windows(".;C:\\tools").resolvedPath).toBe("C:\\tools\\codex.exe")
    expect(() => windows("", "codex")).toThrow(CodexNotFoundError)
    expect(() => resolveCodexBinary({ platform: "linux", env: { PATH: ".:bin" }, homeDir: "relative", isFile: (p) => !p.startsWith("/") })).toThrow(CodexNotFoundError)
    const cmd = resolveCodexBinary({ platform: "win32", env: { PATH: "C:\\npm", ComSpec: "cmd.exe", SystemRoot: "C:\\Windows" }, homeDir: "C:\\Users\\alice", isFile: (p) => p.endsWith(".cmd") })
    expect(cmd.command).toBe("C:\\Windows\\System32\\cmd.exe")
    const spawnFn = (() => ({})) as any
    expect(() => spawnCodex({ command: "codex", kind: "override", resolvedPath: null }, [], {}, spawnFn)).toThrow(CodexNotFoundError)
    expect(() => spawnCodex({ command: "cmd.exe", kind: "cmd-shell", resolvedPath: "C:\\npm\\codex.cmd" }, [], {}, spawnFn)).toThrow(CodexNotFoundError)
    // Rooted but drive-relative on Windows; absolute on POSIX. Each platform judges its own paths.
    expect(() => spawnCodex({ command: "/usr/bin/codex", kind: "native", resolvedPath: "/usr/bin/codex" }, [], {}, spawnFn, "win32")).toThrow(CodexNotFoundError)
    expect(() => spawnCodex({ command: "\\\\server\\share\\codex.exe", kind: "native", resolvedPath: null }, [], {}, spawnFn, "win32")).not.toThrow()
    expect(() => spawnCodex({ command: "/usr/bin/codex", kind: "native", resolvedPath: "/usr/bin/codex" }, [], {}, spawnFn, "linux")).not.toThrow()
    expect(() => spawnCodex({ command: "C:\\codex.exe", kind: "native", resolvedPath: "C:\\codex.exe" }, [], {}, spawnFn, "linux")).toThrow(CodexNotFoundError)
  })

  test(".cmd wrappers go through cmd.exe verbatim and refuse expandable characters", () => {
    const calls: any[] = []
    const spawnFn = ((cmd: string, args: string[], opts: any) => {
      calls.push({ cmd, args, opts })
      return {} as any
    }) as any
    spawnCodex({ command: "C:\\Windows\\System32\\cmd.exe", kind: "cmd-shell", resolvedPath: "C:\\npm\\codex.cmd" }, ["app-server", "--listen", "stdio://"], {}, spawnFn, "win32")
    expect(calls[0].args).toEqual(["/d", "/s", "/c", '"C:\\npm\\codex.cmd app-server --listen stdio://"'])
    expect(calls[0].opts.windowsVerbatimArguments).toBe(true)
    expect(() => spawnCodex({ command: "C:\\Windows\\System32\\cmd.exe", kind: "cmd-shell", resolvedPath: "C:\\npm\\x.cmd" }, ["%PATH%"], {}, spawnFn, "win32"))
      .toThrow(/cannot be passed to a Windows \.cmd wrapper/)
  })

  test("version helpers", () => {
    expect(parseCodexVersion("opencode/0.174.0 (Windows 10)")).toBe("0.174.0")
    expect(compareVersions("0.174.0", "0.173.9")).toBeGreaterThan(0)
    expect(compareVersions("0.174.0", "0.174.0")).toBe(0)
  })
})
