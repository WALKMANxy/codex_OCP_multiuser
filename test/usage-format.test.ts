import { expect, test } from "bun:test"
import { resetText, usageLines, weekdayClock, windowLabel } from "../src/usage-format.js"

const now = Date.UTC(2026, 0, 1, 12, 0, 0)
const sec = (ms: number) => Math.floor((now + ms) / 1000)

test("window labels follow the window length", () => {
  expect(windowLabel({ usedPercent: 1, windowMinutes: 300, resetsAt: null }, "x")).toBe("5 h")
  expect(windowLabel({ usedPercent: 1, windowMinutes: 10080, resetsAt: null }, "x")).toBe("Weekly")
  expect(windowLabel({ usedPercent: 1, windowMinutes: null, resetsAt: null }, "5 h")).toBe("5 h")
})

test("reset text is relative for the next day", () => {
  expect(resetText(null, now)).toBe("")
  expect(resetText(sec(-1000), now)).toBe("resets now")
  expect(resetText(sec(25 * 60_000), now)).toBe("resets in 25 min")
  expect(resetText(sec(150 * 60_000), now)).toBe("resets in 2 h 30 min")
})

test("a reset days away shows the weekday and local time, without the locale methods", () => {
  const at = new Date(2026, 11, 27, 1, 56, 1)
  expect(weekdayClock(at)).toBe("Sun 01:56")
  const original = Date.prototype.toLocaleString
  Date.prototype.toLocaleString = Date.prototype.toISOString
  try {
    expect(resetText(Math.floor(at.getTime() / 1000), at.getTime() - 3 * 86_400_000)).toBe("resets Sun 01:56")
  } finally {
    Date.prototype.toLocaleString = original
  }
})

test("usage lines list both windows, credits and free resets (shown, never used)", () => {
  const lines = usageLines({
    profileId: "codex-default", fetchedAt: now, planType: "plus", limitReached: null, error: null,
    primary: { usedPercent: 12.4, windowMinutes: 300, resetsAt: sec(60 * 60_000) },
    secondary: { usedPercent: 40, windowMinutes: 10080, resetsAt: null },
    credits: { hasCredits: true, unlimited: false, balance: "5" },
    resetCredits: 1,
  }, now)
  expect(lines).toEqual([
    "5 h: 12% used, resets in 1 h 0 min",
    "Weekly: 40% used",
    "Credits: 5",
    "Free resets available: 1 (never used automatically)",
  ])
})
