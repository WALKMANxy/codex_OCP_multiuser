import { homedir } from "node:os"
import { parseArgs } from "node:util"
import { AuthManager } from "./auth.js"
import { CODEX_FOREIGN_AUTH_ENV_KEYS, resolveCodexBinary } from "./codex-binary.js"
import { DEFAULT_PROFILE_ID, addProfileToRegistry, removeProfileFromRegistry, resolveEffectiveProfiles } from "./registry.js"
import { ServerManager, type ServerManagerOptions } from "./server-manager.js"
import { UsageTracker } from "./usage.js"
import { usageLines } from "./usage-format.js"

const HELP = `Usage: codex-multiuser <command>
  list
  add [name] [--id ID] [--home PATH]
  login [id] [--device | --api-key-env VARIABLE]
  status [id] [--usage]
  logout [id] [--yes]
  remove <id> [--delete-home]
  shim <id>
Defaults to codex-default for login, status and logout. Shim prints a script for the current platform.`

export async function runCli(
  args: string[],
  io = { out: (s: string) => console.log(s), err: (s: string) => console.error(s) },
  paths = { homeDir: homedir(), env: process.env },
  /** Test seam: overrides for the app-server manager. */
  serverOverrides: Partial<ServerManagerOptions> = {},
): Promise<number> {
  const [command, ...rest] = args
  if (!command || command === "--help" || rest.includes("--help")) {
    io.out(HELP)
    return 0
  }
  const schema: Record<string, Record<string, { type: "string" | "boolean" }>> = {
    list: {},
    add: { id: { type: "string" }, home: { type: "string" } },
    login: { device: { type: "boolean" }, "api-key-env": { type: "string" } },
    status: { usage: { type: "boolean" } },
    logout: { yes: { type: "boolean" } },
    remove: { "delete-home": { type: "boolean" } },
    shim: {},
  }
  if (!Object.hasOwn(schema, command)) {
    io.err(HELP)
    return 2
  }
  let name: string | undefined
  let flags: Record<string, string | boolean | undefined>
  try {
    const parsed = parseArgs({ args: rest, options: schema[command], allowPositionals: true })
    if (parsed.positionals.length > (command === "list" ? 0 : 1)) throw new Error("Too many arguments")
    ;[name] = parsed.positionals
    flags = parsed.values
    if ((command === "remove" || command === "shim") && !name) throw new Error(`${command} needs a profile ID`)
    if (flags.device && flags["api-key-env"]) throw new Error("Choose one sign-in method")
  } catch (error) {
    io.err((error as Error).message)
    return 2
  }
  try {
    if (command === "add") {
      const profile = await addProfileToRegistry({ ...paths, name, id: flags.id as string | undefined, codexHome: flags.home as string | undefined })
      io.out(`${profile.id}\t${profile.name}\t${profile.codexHome}`)
      return 0
    }
    if (command === "remove") {
      await removeProfileFromRegistry({ ...paths, id: name!, deleteHome: flags["delete-home"] === true })
      io.out(`Removed ${name}`)
      return 0
    }
    const { profiles, registry } = await resolveEffectiveProfiles(paths)
    if (command === "list") {
      for (const profile of profiles) io.out(`${profile.id}\t${profile.name}\t${profile.codexHome}`)
      return 0
    }
    const id = name ?? DEFAULT_PROFILE_ID
    const profile = profiles.find((candidate) => candidate.id === id)
    if (!profile) throw new Error(`Unknown profile: ${id}`)
    if (command === "shim") {
      const binary = resolveCodexBinary({ ...paths, codexPath: registry.codexPath })
      const target = binary.resolvedPath ?? binary.command
      const keys = CODEX_FOREIGN_AUTH_ENV_KEYS
      if (process.platform === "win32") {
        if ([target, profile.codexHome].some((value) => /[%!"\r\n\0]/.test(value))) throw new Error("Cannot quote this path in a cmd shim")
        io.out(["@echo off", "setlocal DisableDelayedExpansion", ...keys.map((key) => `set "${key}="`),
          `set "CODEX_HOME=${profile.codexHome}"`, `"${target}" %*`].join("\r\n"))
      } else {
        const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
        io.out(`#!/bin/sh\nunset ${keys.join(" ")}\nexport CODEX_HOME=${quote(profile.codexHome)}\nexec ${quote(target)} "$@"`)
      }
      return 0
    }
    const manager = new ServerManager({ ...paths, cwd: process.cwd(), codexPath: registry.codexPath, ...serverOverrides })
    const auth = new AuthManager(manager)
    try {
      if (command === "logout") {
        if (id === DEFAULT_PROFILE_ID && !flags.yes) {
          io.err("Signing out of the default profile also signs out Codex desktop and CLI. Confirm with --yes.")
          return 2
        }
        await auth.logout(profile)
        io.out(`Signed out of ${id}`)
      } else if (command === "status") {
        const { account, requiresOpenaiAuth } = await auth.status(profile)
        io.out(account ? `Signed in (${account.type})` : requiresOpenaiAuth ? "Sign in required" : "No sign-in required")
        let usageFailed = false
        if (flags.usage && account) {
          const tracker = new UsageTracker(manager)
          try {
            const summary = await tracker.get(profile, true)
            if (summary.error) {
              io.err(`Rate limits: ${summary.error}`)
              usageFailed = true
            } else if (!summary.fetchedAt) io.out("Rate limits: no data from Codex yet")
            else {
              if (summary.planType) io.out(`Plan: ${summary.planType}`)
              for (const line of usageLines(summary)) io.out(line)
              if (summary.limitReached) io.out(`Limit reached: ${summary.limitReached}`)
            }
          } finally {
            tracker.dispose()
          }
        }
        return (!account && requiresOpenaiAuth) || usageFailed ? 1 : 0
      } else if (command === "login") {
        const variable = flags["api-key-env"] as string | undefined
        const apiKey = variable ? paths.env[variable] : undefined
        if (variable && !apiKey) throw new Error("The requested API key environment variable is empty")
        const job = auth.login(profile, apiKey ? { type: "apiKey", apiKey } : { type: flags.device ? "chatgptDeviceCode" : "chatgpt" })
        const cancel = () => job.cancel()
        process.once("SIGINT", cancel)
        try {
          const ready = await job.ready
          if (ready.phase === "awaiting_browser") {
            io.out(ready.url)
            if (ready.userCode) io.out(`Device code: ${ready.userCode}`)
          }
          const result = await job.done
          if (result.phase === "cancelled") return 130
          if (result.phase !== "succeeded") throw new Error(result.phase === "failed" ? result.message : "Sign-in failed")
          io.out(`Signed in to ${id}`)
        } finally {
          process.off("SIGINT", cancel)
        }
      }
      return 0
    } finally {
      await auth.dispose()
      await manager.dispose()
    }
  } catch (error) {
    io.err((error as Error).message)
    return 1
  }
}
