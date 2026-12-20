import { describe, expect, test } from "bun:test"
import { formatSubagents, listSubagents, subagentEntry, toMillis } from "../src/subagents-tool.js"

const NOW = Date.parse("2026-12-20T12:00:00Z")
const child = (id: string, title: string, time: Record<string, unknown>, outcome?: string) =>
  ({ id, title, agent: "general", parentID: "ses_parent", time: { created: time.created ?? NOW - 3_600_000, updated: NOW, ...time }, ...(outcome ? { outcome } : {}) })

describe("subagents tool", () => {
  test("a child is running while its latest execution started after the previous one ended", () => {
    expect(subagentEntry(child("a", "A", { busy: NOW - 60_000 }))?.state).toBe("running")
    expect(subagentEntry(child("b", "B", { busy: NOW - 60_000, idle: NOW - 120_000 }, "succeeded"))?.state).toBe("running")
    expect(subagentEntry(child("c", "C", { busy: NOW - 120_000, idle: NOW - 60_000 }, "succeeded"))?.state).toBe("succeeded")
    expect(subagentEntry(child("d", "D", { busy: NOW - 120_000, idle: NOW - 60_000 }, "failed"))?.state).toBe("failed")
    expect(subagentEntry(child("e", "E", {}))?.state).toBe("idle")
  })

  test("times as OpenCode may give them", () => {
    expect(toMillis(NOW)).toBe(NOW)
    expect(toMillis(new Date(NOW))).toBe(NOW)
    expect(toMillis("2026-12-20T12:00:00Z")).toBe(NOW)
    expect(toMillis({ epochMilliseconds: NOW })).toBe(NOW)
    expect(toMillis(undefined)).toBeUndefined()
  })

  test("lists every page of the chat's children, newest first, and says which are running", async () => {
    const calls: any[] = []
    const pages = [
      { data: [child("ses_old", "Review BMW", { created: NOW - 7_200_000, busy: NOW - 7_200_000, idle: NOW - 3_000_000 }, "succeeded")], cursor: { next: "c2" } },
      { data: [child("ses_new", "Fix Fiat", { created: NOW - 600_000, busy: NOW - 600_000 })], cursor: {} },
    ]
    const { entries, truncated } = await listSubagents(async (input) => {
      calls.push(input)
      return pages[calls.length - 1]
    }, "ses_parent")
    expect(calls.map((c) => [c.parentID, c.cursor])).toEqual([["ses_parent", undefined], ["ses_parent", "c2"]])
    expect(entries.map((e) => e.sessionID)).toEqual(["ses_new", "ses_old"])
    expect(truncated).toBe(false)
    const text = formatSubagents(entries, NOW)
    expect(text).toContain("2 subagents (1 running, 1 succeeded):")
    expect(text).toContain("- [running] Fix Fiat | agent=general | sessionID=ses_new | started 10m ago")
    expect(text).toContain("- [succeeded] Review BMW | agent=general | sessionID=ses_old | started 2h 0m ago | ended 50m ago")
    expect(formatSubagents(entries, NOW, true)).not.toContain("Review BMW")
  })

  test("no children, and none running", () => {
    expect(formatSubagents([], NOW)).toBe("This chat has started no subagents.")
    expect(formatSubagents([{ sessionID: "x", state: "succeeded" }], NOW, true)).toBe("No subagent is running (1 succeeded).")
    // Only some pages were read: no definite answer.
    expect(formatSubagents([{ sessionID: "x", state: "succeeded" }], NOW, true, true)).toContain("more subagents than were listed")
  })
})
