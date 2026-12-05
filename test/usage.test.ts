import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { UsageTracker, type UsageSummary } from "../src/usage.js"
import { serverFixture } from "./server-fixture.js"

const limits = {
  limitId: "codex",
  primary: { usedPercent: 9, windowDurationMins: 300, resetsAt: 1_900_000_000 },
  secondary: { usedPercent: 62, windowDurationMins: 10080, resetsAt: 1_900_500_000 },
  credits: { hasCredits: false, unlimited: false, balance: "0" },
  planType: "plus",
  rateLimitReachedType: null,
}

test("reads limits on demand, caches them, and counts free resets without using them", async () => {
  const fixture = await serverFixture({
    handlers: {
      "account/rateLimits/read": {
        result: { rateLimits: limits, rateLimitsByLimitId: { codex: limits }, rateLimitResetCredits: { availableCount: 1, credits: [] } },
      },
    },
  })
  const changes: UsageSummary[] = []
  const usage = new UsageTracker(fixture.manager, (summary) => changes.push(summary))
  try {
    await mkdir(fixture.profile.codexHome)
    const first = await usage.get(fixture.profile)
    expect(first).toMatchObject({
      profileId: fixture.profile.id,
      primary: { usedPercent: 9, windowMinutes: 300 },
      secondary: { usedPercent: 62, windowMinutes: 10080 },
      planType: "plus",
      resetCredits: 1,
      error: null,
    })
    await usage.get(fixture.profile)
    const log = await fixture.log()
    expect(log.filter((m) => m.method === "account/rateLimits/read")).toHaveLength(1)
    expect(log.some((m) => typeof m.method === "string" && m.method.includes("rateLimitResetCredit"))).toBe(false)
    await usage.get(fixture.profile, true)
    expect((await fixture.log()).filter((m) => m.method === "account/rateLimits/read")).toHaveLength(2)
    expect(changes.length).toBe(2)
  } finally {
    usage.dispose()
    await fixture.dispose()
  }
})

test("pushed rate limits update the snapshot without a read", async () => {
  const fixture = await serverFixture({
    handlers: { "account/read": { result: { account: null, requiresOpenaiAuth: true }, steps: [{ notify: { method: "account/rateLimits/updated", params: { rateLimits: limits } } }] } },
  })
  const changes: UsageSummary[] = []
  const usage = new UsageTracker(fixture.manager, (summary) => changes.push(summary))
  try {
    await mkdir(fixture.profile.codexHome)
    const lease = await fixture.manager.acquire(fixture.profile)
    await lease.client.request("account/read", {})
    lease.release()
    const start = Date.now()
    while (!changes.length && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10))
    expect(usage.peek(fixture.profile.id).secondary?.usedPercent).toBe(62)
    expect((await fixture.log()).some((m) => m.method === "account/rateLimits/read")).toBe(false)
  } finally {
    usage.dispose()
    await fixture.dispose()
  }
})

test("a read that finishes after forget() is neither stored nor announced", async () => {
  const fixture = await serverFixture({})
  const changes: UsageSummary[] = []
  let usage!: UsageTracker
  const servers = {
    subscribe: () => () => {},
    acquire: async () => ({
      client: { request: async () => { usage.forget(fixture.profile.id); return { rateLimits: limits } } },
      release: () => {},
    }),
  }
  usage = new UsageTracker(servers as never, (summary) => changes.push(summary))
  try {
    await mkdir(fixture.profile.codexHome)
    const summary = await usage.get(fixture.profile)
    expect(summary.primary).toBeNull()
    expect(usage.peek(fixture.profile.id).primary).toBeNull()
    expect(changes).toHaveLength(0)
  } finally {
    usage.dispose()
    await fixture.dispose()
  }
})

test("a failed read stores the error with secrets redacted", async () => {
  const secret = "sk-abcdefghijklmnopqrstuvwxyz123456"
  const fixture = await serverFixture({
    handlers: { "account/rateLimits/read": { error: { code: -32000, message: `rejected key ${secret}` } } },
  })
  const usage = new UsageTracker(fixture.manager)
  try {
    await mkdir(fixture.profile.codexHome)
    const summary = await usage.get(fixture.profile)
    expect(summary.error).toContain("rejected key")
    expect(summary.error).not.toContain(secret)
    expect(usage.peek(fixture.profile.id).error).not.toContain(secret)
  } finally {
    usage.dispose()
    await fixture.dispose()
  }
})

test("a missing home is never created to read limits", async () => {
  const fixture = await serverFixture({})
  const usage = new UsageTracker(fixture.manager)
  try {
    const summary = await usage.get(fixture.profile)
    expect(summary.fetchedAt).toBe(0)
    expect(summary.primary).toBeNull()
  } finally {
    usage.dispose()
    await fixture.dispose()
  }
})
