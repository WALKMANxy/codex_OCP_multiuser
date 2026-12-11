import { expect, test } from "bun:test"
import { setTimeout as sleep } from "node:timers/promises"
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
