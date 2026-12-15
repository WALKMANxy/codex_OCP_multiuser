import { expect, test } from "bun:test"
import type { ChildProcess } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { AppServerClient } from "../src/app-server-client.js"
import { ServerManager } from "../src/server-manager.js"
import { serverFixture } from "./server-fixture.js"

test("leases share one process per profile; idle shutdown waits for the last release", async () => {
  const fixture = await serverFixture({}, 30)
  const { manager, profile } = fixture
  try {
    const [a, b] = await Promise.all([manager.acquire(profile), manager.acquire(profile)])
    const other = await manager.acquire({ ...profile, id: "codex1", codexHome: `${profile.codexHome}1` })
    expect(a.client).toBe(b.client)
    expect(other.client).not.toBe(a.client)
    other.release()
    a.release()
    await sleep(60)
    expect(b.client.closed).toBe(false)
    const exited = new Promise<void>((resolve) => manager.subscribe({
      exit: (_, client) => { if (client === b.client) resolve() },
    }))
    b.release()
    await exited
    const restarted = await manager.acquire(profile)
    expect(restarted.client).not.toBe(b.client)
    restarted.release()
  } finally {
    await fixture.dispose()
  }
})

test("a hold keeps a running server from its idle stop and never starts one", async () => {
  const fixture = await serverFixture({}, 30)
  const { manager, profile } = fixture
  try {
    const lease = await manager.acquire(profile)
    const hold = manager.hold(profile.id, lease.client)
    expect(hold?.client).toBe(lease.client)
    lease.release()
    await sleep(80)
    expect(lease.client.closed).toBe(false)
    const exited = new Promise<void>((resolve) => manager.subscribe({ exit: (_, client) => { if (client === lease.client) resolve() } }))
    hold!.release()
    await exited
    // No server runs: nothing to hold.
    expect(manager.hold(profile.id, lease.client)).toBeUndefined()
  } finally {
    await fixture.dispose()
  }
})

test("a stdin error marks the client closed so acquire disposes it and starts a fresh server", async () => {
  const fixture = await serverFixture({})
  const children: ChildProcess[] = []
  const baseCreate = fixture.serverOptions.createClient
  const manager = new ServerManager({
    ...fixture.serverOptions,
    createClient: (options) => {
      const base = baseCreate(options)
      const baseOpts = (base as unknown as { options: ConstructorParameters<typeof AppServerClient>[0] }).options
      return new AppServerClient({
        ...baseOpts,
        spawnFn: ((command: string, args: readonly string[], spawnOptions: any) => {
          const child = baseOpts.spawnFn!(command, args as any, spawnOptions)
          children.push(child)
          return child
        }) as typeof baseOpts.spawnFn,
      })
    },
  })
  try {
    const first = await manager.acquire(fixture.profile)
    const exited = new Promise<void>((resolve) => manager.subscribe({
      exit: (_, client) => { if (client === first.client) resolve() },
    }))
    // Simulate a broken input pipe while the process is still running.
    children[0]!.stdin!.emit("error", new Error("EPIPE"))
    expect(first.client.closed).toBe(true)
    await expect(first.client.request("account/read", { refreshToken: false })).rejects.toThrow(/not running/)
    first.release()

    const second = await manager.acquire(fixture.profile)
    await exited
    expect(second.client).not.toBe(first.client)
    expect(second.client.closed).toBe(false)
    expect((await second.client.request("account/read", { refreshToken: false })).account.type).toBe("chatgpt")
    second.release()
  } finally {
    await manager.dispose()
    await fixture.dispose()
  }
})
