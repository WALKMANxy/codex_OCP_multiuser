import { expect, test } from "bun:test"
import { WindowsSandbox } from "../src/sandbox.js"
import { serverFixture } from "./server-fixture.js"

test("Windows readiness is cached per process and explicit setup invalidates it", async () => {
  const fixture = await serverFixture({ handlers: {
    "windowsSandbox/readiness": { result: { status: "notConfigured" } },
    "windowsSandbox/setupStart": {
      result: { started: true },
      steps: [{ notify: { method: "windowsSandbox/setupCompleted", params: { mode: "unelevated", success: true } } }],
    },
  } })
  const sandbox = new WindowsSandbox(fixture.manager, "win32")
  try {
    expect(await sandbox.readiness(fixture.profile)).toBe("notConfigured")
    expect(await sandbox.readiness(fixture.profile)).toBe("notConfigured")
    const first = sandbox.setup(fixture.profile, "unelevated", fixture.dir)
    const second = sandbox.setup(fixture.profile, "unelevated", fixture.dir)
    expect(first).toBe(second)
    expect(await first).toBe(true)
    expect(await sandbox.readiness(fixture.profile)).toBe("notConfigured")
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "windowsSandbox/readiness")).toHaveLength(2)
    expect(log.filter((message) => message.method === "windowsSandbox/setupStart")).toHaveLength(1)
  } finally {
    await fixture.dispose()
  }
})
