import { describe, expect, test } from "bun:test"
import { MAX_TOOL_RESULT_CHARS, TurnTranslator } from "../src/turn-translator.js"

const THREAD = "0194f000-0000-7000-8000-000000000001"
const OTHER_THREAD = "0194f000-0000-7000-8000-000000000099"
const TURN = "turn-001"
const OTHER_TURN = "turn-002"

function base(extra: Record<string, unknown> = {}) {
  return { threadId: THREAD, turnId: TURN, ...extra }
}

describe("TurnTranslator", () => {
  describe("agentMessage & plan text streaming", () => {
    test("streams agentMessage deltas and suppresses duplicate text on item/completed (probe Turn 1)", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })

      // Probe Turn 1: userMessage ignored
      expect(
        tr.handle("item/started", {
          ...base(),
          startedAtMs: 1700000000000,
          item: { type: "userMessage", id: "u-1", clientId: null, content: [{ type: "text", text: "ping" }] },
        }),
      ).toEqual([])
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 1700000000001,
          item: { type: "userMessage", id: "u-1", clientId: null, content: [{ type: "text", text: "ping" }] },
        }),
      ).toEqual([])

      // agentMessage started (empty text, lazy open)
      expect(
        tr.handle("item/started", {
          ...base(),
          startedAtMs: 1700000000002,
          item: { type: "agentMessage", id: "msg-1", phase: "final_answer", text: "" },
        }),
      ).toEqual([])

      // empty delta ignored
      expect(tr.handle("item/agentMessage/delta", { ...base(), itemId: "msg-1", delta: "" })).toEqual([])

      // deltas stream text-start + text-delta
      expect(tr.handle("item/agentMessage/delta", { ...base(), itemId: "msg-1", delta: "po" })).toEqual([
        { type: "text-start", id: "msg-1", providerMetadata: { codexPhase: { phase: "final_answer" } } },
        { type: "text-delta", id: "msg-1", delta: "po" },
      ])
      expect(tr.handle("item/agentMessage/delta", { ...base(), itemId: "msg-1", delta: "ng" })).toEqual([
        { type: "text-delta", id: "msg-1", delta: "ng" },
      ])

      // completed closes block without duplicating "pong"
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 1700000000010,
          item: { type: "agentMessage", id: "msg-1", phase: "final_answer", text: "pong" },
        }),
      ).toEqual([{ type: "text-end", id: "msg-1", providerMetadata: { codexPhase: { phase: "final_answer" } } }])
    })

    test("emits text from item/completed when no deltas arrived, and suppresses duplicate completed", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const completed = {
        ...base(),
        completedAtMs: 1700000000010,
        item: { type: "agentMessage", id: "msg-2", phase: "commentary", text: "Checking files..." },
      }
      expect(tr.handle("item/completed", completed)).toEqual([
        { type: "text-start", id: "msg-2", providerMetadata: { codexPhase: { phase: "commentary" } } },
        { type: "text-delta", id: "msg-2", delta: "Checking files..." },
        { type: "text-end", id: "msg-2", providerMetadata: { codexPhase: { phase: "commentary" } } },
      ])
      expect(tr.handle("item/completed", completed)).toEqual([])
    })

    test("translates plan item deltas and completed plan without duplication", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      expect(tr.handle("item/plan/delta", { ...base(), itemId: "plan-1", delta: "1. Step A\n" })).toEqual([
        { type: "text-start", id: "plan-1" },
        { type: "text-delta", id: "plan-1", delta: "1. Step A\n" },
      ])
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 1,
          item: { type: "plan", id: "plan-1", text: "1. Step A\n" },
        }),
      ).toEqual([{ type: "text-end", id: "plan-1" }])

      // plan item without deltas
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 2,
          item: { type: "plan", id: "plan-2", text: "Final plan" },
        }),
      ).toEqual([
        { type: "text-start", id: "plan-2" },
        { type: "text-delta", id: "plan-2", delta: "Final plan" },
        { type: "text-end", id: "plan-2" },
      ])
    })
  })

  describe("reasoning blocks", () => {
    test("streams summaryTextDelta, inserts blank line on summaryPartAdded boundary, and closes on completed", () => {
      const tr = new TurnTranslator({ threadId: THREAD })

      // First summaryPartAdded (index 0) before any delta produces no leading blank line
      expect(
        tr.handle("item/reasoning/summaryPartAdded", { ...base(), itemId: "r-1", summaryIndex: 0 }),
      ).toEqual([])

      expect(
        tr.handle("item/reasoning/summaryTextDelta", {
          ...base(),
          itemId: "r-1",
          delta: "Inspecting code",
          summaryIndex: 0,
        }),
      ).toEqual([
        { type: "reasoning-start", id: "r-1" },
        { type: "reasoning-delta", id: "r-1", delta: "Inspecting code" },
      ])

      // Second part boundary adds blank line
      expect(
        tr.handle("item/reasoning/summaryPartAdded", { ...base(), itemId: "r-1", summaryIndex: 1 }),
      ).toEqual([{ type: "reasoning-delta", id: "r-1", delta: "\n\n" }])

      expect(
        tr.handle("item/reasoning/textDelta", {
          ...base(),
          itemId: "r-1",
          delta: "Raw thought",
          contentIndex: 0,
        }),
      ).toEqual([{ type: "reasoning-delta", id: "r-1", delta: "Raw thought" }])

      // Completed closes without duplicating
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 10,
          item: { type: "reasoning", id: "r-1", summary: ["Inspecting code"], content: ["Raw thought"] },
        }),
      ).toEqual([{ type: "reasoning-end", id: "r-1" }])
    })

    test("emits reasoning from item/completed when no deltas arrived", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 10,
          item: { type: "reasoning", id: "r-2", summary: ["Part A", "Part B"], content: ["Detail"] },
        }),
      ).toEqual([
        { type: "reasoning-start", id: "r-2" },
        { type: "reasoning-delta", id: "r-2", delta: "Part A\n\nPart B\n\nDetail" },
        { type: "reasoning-end", id: "r-2" },
      ])
    })
  })

  describe("Codex waiting in its turn (sleep, wait_agent)", () => {
    // Shapes as the app-server sends them (probed on Codex 0.177).
    const sleep = (completedAtMs: number | null) => ({ type: "sleep", id: "call-s", durationMs: 20_000, startedAtMs: 1_000, completedAtMs })
    const wait = (status: string, completedAtMs: number | null, agentsStates: Record<string, unknown> = {}, receiverThreadIds: string[] = []) => ({
      type: "collabAgentToolCall", id: "call-w", tool: "wait", status, senderThreadId: THREAD, receiverThreadIds,
      prompt: null, model: null, reasoningEffort: null, agentsStates, startedAtMs: 1_000, completedAtMs,
    })
    const cards = (parts: any[]) => parts.filter((part) => part.type === "tool-input-start").map((part) => [part.toolName, part.title])
    const results = (parts: any[]) => parts.filter((part) => part.type === "tool-result").map((part) => [part.toolName, part.result])

    test("a sleep is a card that closes with the time waited", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      const started = tr.handle("item/started", { ...base(), item: sleep(null) })
      expect(cards(started)).toEqual([["sleep", "Wait 20s"]])
      const done = tr.handle("item/completed", { ...base(), item: sleep(21_000) })
      expect(results(done)).toEqual([["sleep", "Waited 20s."]])
    })

    test("a wait with no Codex subagent running says so; one with a finished agent says that", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      expect(cards(tr.handle("item/started", { ...base(), item: wait("inProgress", null) }))).toEqual([["wait_agent", "Wait for Codex subagents"]])
      expect(results(tr.handle("item/completed", { ...base(), item: wait("completed", 11_000) })))
        .toEqual([["wait_agent", "No Codex subagent was running; stopped waiting after 10s."]])
      const other = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      other.handle("item/started", { ...base(), item: wait("inProgress", null, {}, ["kid"]) })
      expect(results(other.handle("item/completed", { ...base(), item: wait("completed", 4_000, { kid: { status: "completed", message: "ok" } }, ["kid"]) })))
        .toEqual([["wait_agent", "1 Codex subagent finished after 3s."]])
    })
  })

  describe("commandExecution", () => {
    const command = (id: string, extra: Record<string, unknown> = {}) => ({
      type: "commandExecution", id, command: "npm run dev", cwd: "/p", processId: "41", source: "unifiedExecStartup",
      status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null, ...extra,
    })
    const results = (parts: any[]) => parts.filter((part) => part.type === "tool-result")
    const lines = (parts: any[]) => parts.filter((part) => part.type === "reasoning-delta").map((part) => part.delta).join("")

    test("a command still running when Codex moves on is shown as running in the background", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      tr.handle("item/started", { ...base(), item: command("cmd-bg") })
      tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "cmd-bg", delta: "listening on 3000" })
      expect(tr.hasOpenTools()).toBe(true)
      // Codex's request is done (its usage is reported once its tool calls returned): the command
      // yielded and runs on.
      const moved = tr.requestDone()
      expect(results(moved)).toEqual([expect.objectContaining({
        toolCallId: "cmd-bg", isError: false,
        result: { output: "listening on 3000\n\nStill running in the background. Codex can check on it later; Running now in the Codex popover can stop it.", status: "background" },
      })])
      expect(tr.hasOpenTools()).toBe(false)
      // Its end, later in the turn, is a line (the tool call already has its result).
      const ended = tr.handle("item/completed", { ...base(), item: command("cmd-bg", { status: "completed", exitCode: 0, durationMs: 65_000 }) })
      expect(results(ended)).toEqual([])
      expect(lines([...ended, ...tr.finish()])).toBe("✓ Background command npm run dev finished (exit 0) after 1m 5s\n")
    })

    test("a message streamed in the same request while the command runs in the foreground leaves it open", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      tr.handle("item/started", { ...base(), item: command("cmd-fg") })
      // Codex runs a call while the rest of its response streams (probe P7).
      const parts = [
        ...tr.handle("item/started", { ...base(), item: { type: "reasoning", id: "r-1", summary: [], content: [] } }),
        ...tr.handle("item/started", { ...base(), item: { type: "agentMessage", id: "m-1", text: "" } }),
      ]
      expect(results(parts)).toEqual([])
      expect(tr.hasOpenTools()).toBe(true)
      const done = tr.handle("item/completed", { ...base(), item: command("cmd-fg", { status: "completed", exitCode: 0, aggregatedOutput: "ok", durationMs: 15_000 }) })
      expect(results(done)).toEqual([expect.objectContaining({ result: { output: "ok", exitCode: 0, durationMs: 15_000 } })])
    })

    test("a command still running when the turn ends (or is stopped) gets a result saying it goes on", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      tr.handle("item/started", { ...base(), item: command("cmd-fg") })
      const ended = tr.endTurn()
      expect(results(ended)).toEqual([expect.objectContaining({ toolCallId: "cmd-fg", isError: false, result: expect.objectContaining({ status: "background" }) })])
      expect(tr.hasOpenTools()).toBe(false)
    })

    test("a command that ends before Codex moves on keeps its normal result", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      tr.handle("item/started", { ...base(), item: command("cmd-1") })
      const done = tr.handle("item/completed", { ...base(), item: command("cmd-1", { status: "completed", exitCode: 0, aggregatedOutput: "ok", durationMs: 5 }) })
      expect(results(done)).toEqual([expect.objectContaining({ result: { output: "ok", exitCode: 0, durationMs: 5 } })])
      expect(results(tr.handle("item/started", { ...base(), item: { type: "agentMessage", id: "m", text: "" } }))).toEqual([])
      expect(results(tr.endTurn())).toEqual([])
    })

    test("emits bash card, buffers outputDelta, and settles with exitCode and durationMs", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const started = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "commandExecution",
          id: "cmd-1",
          pluginId: null,
          scriptPath: null,
          command: "npm test",
          cwd: "/home/alice/project",
          processId: "p-1",
          source: "agent",
          status: "inProgress",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      })
      expect(started).toEqual([
        {
          type: "tool-input-start",
          id: "cmd-1",
          toolName: "bash",
          providerExecuted: true,
          dynamic: true,
          title: "npm test",
        },
        { type: "tool-input-end", id: "cmd-1" },
        {
          type: "tool-call",
          toolCallId: "cmd-1",
          toolName: "bash",
          input: JSON.stringify({
            command: "npm test",
            cwd: "/home/alice/project",
            workdir: "/home/alice/project",
            description: "npm test",
          }),
          providerExecuted: true,
          dynamic: true,
        },
      ])

      // Output deltas buffered silently
      expect(
        tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "cmd-1", delta: "line 1\n" }),
      ).toEqual([])
      expect(
        tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "cmd-1", delta: "line 2\n" }),
      ).toEqual([])

      // Completed uses buffered output when aggregatedOutput is null
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 250,
          item: {
            type: "commandExecution",
            id: "cmd-1",
            command: "npm test",
            cwd: "/home/alice/project",
            status: "completed",
            commandActions: [],
            aggregatedOutput: null,
            exitCode: 0,
            durationMs: 249,
          },
        }),
      ).toEqual([
        {
          type: "tool-result",
          toolCallId: "cmd-1",
          toolName: "bash",
          result: { output: "line 1\nline 2\n", exitCode: 0, durationMs: 249 },
          isError: false,
          providerExecuted: true,
          dynamic: true,
        } as any,
      ])
    })

    test("marks non-zero exitCode and declined commands as isError and caps output", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "commandExecution",
          id: "cmd-fail",
          command: "rm -rf /nope",
          cwd: "/home/alice",
          status: "inProgress",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      })
      const declined = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 2,
        item: {
          type: "commandExecution",
          id: "cmd-fail",
          command: "rm -rf /nope",
          cwd: "/home/alice",
          status: "declined",
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: 1,
        },
      })
      expect(declined).toEqual([
        {
          type: "tool-result",
          toolCallId: "cmd-fail",
          toolName: "bash",
          result: { output: "Declined", durationMs: 1, status: "declined" },
          isError: true,
          providerExecuted: true,
          dynamic: true,
        } as any,
      ])

      // Output cap at MAX_TOOL_RESULT_CHARS
      const huge = "x".repeat(MAX_TOOL_RESULT_CHARS + 500)
      const res = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 3,
        item: {
          type: "commandExecution",
          id: "cmd-huge",
          command: "cat big.log",
          cwd: "/home/alice",
          status: "completed",
          commandActions: [],
          aggregatedOutput: huge,
          exitCode: 1,
          durationMs: 5,
        },
      })
      const toolResult = res.find((p) => p.type === "tool-result") as any
      expect(toolResult.isError).toBe(true)
      expect(toolResult.result.exitCode).toBe(1)
      expect(toolResult.result.output.length).toBe(MAX_TOOL_RESULT_CHARS)
      expect(toolResult.result.output.endsWith("…")).toBe(true)
    })

    test("maps single read/search/listFiles commandActions to native OpenCode cards", () => {
      const tr = new TurnTranslator({ threadId: THREAD })

      const readStart = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "commandExecution",
          id: "ca-read",
          command: "cat src/index.ts",
          cwd: "/home/alice",
          status: "inProgress",
          commandActions: [{ type: "read", command: "cat src/index.ts", name: "index.ts", path: "src/index.ts" }],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      })
      expect((readStart[0] as any).toolName).toBe("read")
      expect(JSON.parse((readStart[2] as any).input)).toEqual({ filePath: "src/index.ts", command: "cat src/index.ts" })

      const grepStart = tr.handle("item/started", {
        ...base(),
        startedAtMs: 2,
        item: {
          type: "commandExecution",
          id: "ca-grep",
          command: "rg TODO src",
          cwd: "/home/alice",
          status: "inProgress",
          commandActions: [{ type: "search", command: "rg TODO src", query: "TODO", path: "src" }],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      })
      expect((grepStart[0] as any).toolName).toBe("grep")
      expect(JSON.parse((grepStart[2] as any).input)).toEqual({ pattern: "TODO", path: "src" })

      const listStart = tr.handle("item/started", {
        ...base(),
        startedAtMs: 3,
        item: {
          type: "commandExecution",
          id: "ca-list",
          command: "ls src",
          cwd: "/home/alice",
          status: "inProgress",
          commandActions: [{ type: "listFiles", command: "ls src", path: "src" }],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      })
      expect((listStart[0] as any).toolName).toBe("list")
      expect(JSON.parse((listStart[2] as any).input)).toEqual({ path: "src" })
    })
  })

  describe("fileChange", () => {
    test("emits apply_patch card, supports patchUpdated, and marks declined as isError (probe Turn 3)", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const started = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "fileChange",
          id: "exec-fc-1",
          changes: [{ path: "C:/Users/alice/a.txt", kind: { type: "add" }, diff: "x\n" }],
          status: "inProgress",
        },
      })
      expect(started).toEqual([
        {
          type: "tool-input-start",
          id: "exec-fc-1",
          toolName: "apply_patch",
          providerExecuted: true,
          dynamic: true,
          title: "C:/Users/alice/a.txt",
        },
        { type: "tool-input-end", id: "exec-fc-1" },
        {
          type: "tool-call",
          toolCallId: "exec-fc-1",
          toolName: "apply_patch",
          input: JSON.stringify({
            changes: [{ path: "C:/Users/alice/a.txt", kind: { type: "add" }, diff: "x\n" }],
          }),
          providerExecuted: true,
          dynamic: true,
        },
      ])

      // Declined in probe Turn 3 (changes may be omitted or repeated)
      const completed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 2,
        item: { type: "fileChange", id: "exec-fc-1", changes: [], status: "declined" },
      })
      expect(completed).toEqual([
        {
          type: "tool-result",
          toolCallId: "exec-fc-1",
          toolName: "apply_patch",
          result: {
            status: "declined",
            files: ["C:/Users/alice/a.txt"],
            diff: "--- C:/Users/alice/a.txt (add)\nx\n",
          },
          isError: true,
          providerExecuted: true,
          dynamic: true,
        } as any,
      ])
    })

    test("handles item/fileChange/patchUpdated and multi-file completed status", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const started = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "fileChange",
          id: "fc-2",
          changes: [
            { path: "a.ts", kind: { type: "update", move_path: null }, diff: "+1" },
            { path: "b.ts", kind: { type: "delete" }, diff: "-2" },
          ],
          status: "inProgress",
        },
      })
      expect((started[0] as any).title).toBe("apply_patch (2 files)")

      expect(
        tr.handle("item/fileChange/patchUpdated", {
          ...base(),
          itemId: "fc-2",
          changes: [{ path: "a.ts", kind: { type: "update", move_path: "a2.ts" }, diff: "+updated" }],
        }),
      ).toEqual([])

      const completed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 2,
        item: { type: "fileChange", id: "fc-2", changes: [], status: "completed" },
      })
      expect((completed[0] as any).isError).toBe(false)
      expect((completed[0] as any).result.files).toEqual(["a.ts"])
      expect((completed[0] as any).result.diff).toContain("+updated")
    })
  })

  describe("mcpToolCall", () => {
    test("emits server_tool card, progress line, and flattens result.content or error", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const started = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "mcpToolCall",
          id: "mcp-1",
          server: "github",
          tool: "get_issue",
          status: "inProgress",
          arguments: { number: 42 },
          result: null,
          error: null,
          durationMs: null,
        },
      })
      expect((started[0] as any).toolName).toBe("github_get_issue")
      expect((started[0] as any).title).toBe("github/get_issue")

      const progress = tr.handle("item/mcpToolCall/progress", {
        ...base(),
        itemId: "mcp-1",
        message: "Fetching issue #42",
      })
      expect(progress.map((p) => p.type)).toEqual(["reasoning-start", "reasoning-delta", "reasoning-end"])
      expect((progress[1] as any).delta).toBe("[github_get_issue] Fetching issue #42\n")

      const completed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 2,
        item: {
          type: "mcpToolCall",
          id: "mcp-1",
          server: "github",
          tool: "get_issue",
          status: "completed",
          arguments: { number: 42 },
          result: {
            content: [
              { type: "text", text: "Issue #42: Fix bug" },
              { type: "image", data: "..." },
            ],
            structuredContent: null,
            _meta: null,
          },
          error: null,
          durationMs: 120,
        },
      })
      expect(completed).toEqual([
        {
          type: "tool-result",
          toolCallId: "mcp-1",
          toolName: "github_get_issue",
          result: "Issue #42: Fix bug\n[image]",
          isError: false,
          providerExecuted: true,
          dynamic: true,
        } as any,
      ])

      // Failed MCP call
      const failed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 3,
        item: {
          type: "mcpToolCall",
          id: "mcp-2",
          server: "db",
          tool: "query",
          status: "failed",
          arguments: {},
          result: null,
          error: { message: "connection refused" },
          durationMs: 10,
        },
      })
      const failResult = failed.find((p) => p.type === "tool-result") as any
      expect(failResult.toolName).toBe("db_query")
      expect(failResult.isError).toBe(true)
      expect(failResult.result).toBe("connection refused")
    })
  })

  describe("webSearch", () => {
    test("emits websearch card with query/action and results", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const started = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "webSearch",
          id: "ws-1",
          query: "codex app-server protocol",
          action: { type: "search", query: "codex app-server protocol", queries: ["codex app-server protocol"] },
          results: null,
        },
      })
      expect((started[0] as any).toolName).toBe("websearch")
      expect((started[0] as any).title).toBe("codex app-server protocol")

      const completed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 2,
        item: {
          type: "webSearch",
          id: "ws-1",
          query: "codex app-server protocol",
          action: { type: "search", query: "codex app-server protocol", queries: null },
          results: [{ title: "Docs", url: "https://example.com" }],
        },
      })
      expect(completed).toEqual([
        {
          type: "tool-result",
          toolCallId: "ws-1",
          toolName: "websearch",
          result: JSON.stringify([{ title: "Docs", url: "https://example.com" }]),
          isError: false,
          providerExecuted: true,
          dynamic: true,
        } as any,
      ])
    })
  })

  describe("turn/plan/updated", () => {
    test("maps step statuses to todowrite card", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const parts = tr.handle("turn/plan/updated", {
        ...base(),
        explanation: "Starting implementation",
        plan: [
          { step: "Read spec", status: "completed" },
          { step: "Write translator", status: "inProgress" },
          { step: "Add tests", status: "pending" },
        ],
      })
      expect(parts.map((p) => p.type)).toEqual(["tool-input-start", "tool-input-end", "tool-call", "tool-result"])
      expect((parts[0] as any).toolName).toBe("todowrite")
      expect(JSON.parse((parts[2] as any).input)).toEqual({
        explanation: "Starting implementation",
        todos: [
          { id: "1", content: "Read spec", status: "completed", priority: "medium" },
          { id: "2", content: "Write translator", status: "in_progress", priority: "medium" },
          { id: "3", content: "Add tests", status: "pending", priority: "medium" },
        ],
      })
      expect((parts[3] as any).result).toBe("Starting implementation")
    })
  })

  describe("subagent & collab items", () => {
    test("emits reasoning progress lines and queues them while text is open", () => {
      const tr = new TurnTranslator({ threadId: THREAD })

      // Open a text block
      tr.handle("item/agentMessage/delta", { ...base(), itemId: "m-1", delta: "Working on it" })

      // Subagent events arrive while text is open -> queued, not splitting text
      expect(
        tr.handle("item/started", {
          ...base(),
          startedAtMs: 1,
          item: {
            type: "collabAgentToolCall",
            id: "col-1",
            tool: "spawnAgent",
            status: "inProgress",
            senderThreadId: THREAD,
            receiverThreadIds: ["child-1"],
            prompt: "Audit src/protocol.ts",
            model: "gpt-6-luna",
            reasoningEffort: "medium",
            agentsStates: {},
          },
        }),
      ).toEqual([])

      expect(
        tr.handle("item/started", {
          ...base(),
          startedAtMs: 2,
          item: {
            type: "subAgentActivity",
            id: "sub-1",
            kind: "started",
            agentThreadId: "child-1",
            agentPath: "auditor",
            model: "gpt-6-luna",
            reasoningEffort: null,
          },
        }),
      ).toEqual([])

      // Duplicate subAgentActivity on item/completed is suppressed
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 3,
          item: {
            type: "subAgentActivity",
            id: "sub-1",
            kind: "started",
            agentThreadId: "child-1",
            agentPath: "auditor",
            model: "gpt-6-luna",
            reasoningEffort: null,
          },
        }),
      ).toEqual([])

      // The start line waits until the task is known (spawn result, child work or the end).
      const closed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 4,
        item: { type: "agentMessage", id: "m-1", text: "Working on it" },
      })
      expect(closed.map((p) => p.type)).toEqual(["text-end"])

      // Collab completion emitted immediately since no block is open
      const done = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 5,
        item: {
          type: "collabAgentToolCall",
          id: "col-1",
          tool: "spawnAgent",
          status: "completed",
          senderThreadId: THREAD,
          receiverThreadIds: ["child-1"],
          prompt: null,
          model: null,
          reasoningEffort: null,
          agentsStates: { "child-1": { status: "completed", message: "No issues found" } },
        },
      })
      // No child-thread events seen: the parent's final state ends it at the end of the turn, with its message.
      expect(tr.activity).toHaveLength(1)
      done.push(...tr.endTurn())
      expect(done.filter((p) => p.type === "reasoning-delta").map((p: any) => p.delta).join("")).toMatch(
        /^▸ Subagent auditor started \(gpt-6-luna\): Audit src\/protocol\.ts\n✓ Subagent auditor completed in \d+s: No issues found\n$/,
      )
    })
  })

  describe("lean subagent activity", () => {
    const deltas = (parts: any[]) => parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")
    const spawnStart = { type: "collabAgentToolCall", id: "spawn", tool: "spawnAgent", status: "inProgress", receiverThreadIds: [], prompt: "Count files", model: "gpt-6-luna", agentsStates: {} }
    const spawnDone = { ...spawnStart, status: "completed", receiverThreadIds: ["kid"], prompt: null, model: null, agentsStates: { kid: { status: "running", message: null } } }

    test("the child's own turn starts and ends the task; management calls and parent signals add no lines", () => {
      let clock = 0
      let changes = 0
      const tr = new TurnTranslator({ threadId: THREAD, now: () => clock, onActivity: () => changes++ })
      const all: any[] = []
      const feed = (method: string, item: any) => all.push(...tr.handle(method, { ...base(), item }))
      const child = (method: string, params: any) => all.push(...tr.noteChildEvent("kid", method, { threadId: "kid", turnId: "kt", ...params }))
      feed("item/started", spawnStart)
      child("thread/started", { thread: { id: "kid", agentNickname: "counter" } })
      child("turn/started", { turn: { id: "kt", status: "inProgress" } })
      child("item/started", { item: { type: "userMessage", id: "u", content: [{ type: "text", text: "Count the files" }] } })
      feed("item/completed", spawnDone)
      for (let i = 0; i < 20; i++) {
        feed("item/started", { type: "collabAgentToolCall", id: `w${i}`, tool: "wait", status: "inProgress", receiverThreadIds: ["kid"], agentsStates: {} })
        feed("item/completed", { type: "collabAgentToolCall", id: `w${i}`, tool: "wait", status: "completed", receiverThreadIds: ["kid"], agentsStates: {} })
      }
      feed("item/started", { type: "subAgentActivity", id: "s2", kind: "interacted", agentThreadId: "kid" })
      child("item/started", { item: { type: "commandExecution", id: "c1", command: "ls -1 | wc -l" } })
      child("item/started", { item: { type: "webSearch", id: "c2", query: "token=abcdefgh12345678" } })
      expect(tr.activity).toMatchObject([{ id: "kid", label: "counter", description: "Count the files", tools: 2 }])
      expect(tr.activity[0].lastAction).not.toContain("abcdefgh12345678")
      expect(changes).toBeGreaterThan(0)
      // Parent says completed first, without the result: the child's turn end is awaited.
      feed("item/completed", { type: "subAgentActivity", id: "s3", kind: "completed", agentThreadId: "kid" })
      expect(tr.activity).toHaveLength(1)
      child("item/completed", { item: { type: "agentMessage", id: "m", text: "42 files" } })
      clock = 75_000
      child("turn/completed", { turn: { id: "kt", status: "completed", error: null, durationMs: 74_000 } })
      all.push(...tr.endTurn(), ...tr.finish())
      expect(deltas(all)).toBe("▸ Subagent counter started: Count the files\n✓ Subagent counter completed in 1m 14s · 2 tools: 42 files\n")
      expect(tr.activity).toEqual([])
    })

    test("a failed child turn ends with its error; a new child turn starts a new task", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      const all: any[] = []
      const child = (method: string, turnId: string, params: any) => all.push(...tr.noteChildEvent("kid", method, { threadId: "kid", turnId, ...params }))
      child("turn/started", "t1", { turn: { id: "t1" } })
      child("item/started", "t1", { item: { type: "commandExecution", id: "c", command: "make" } })
      child("turn/completed", "t1", { turn: { id: "t1", status: "failed", error: { message: "Build broke" } } })
      // Late repeats of the finished turn don't bring it back.
      child("item/completed", "t1", { item: { type: "commandExecution", id: "c", command: "make" } })
      expect(tr.activity).toEqual([])
      child("turn/started", "t2", { turn: { id: "t2" } })
      child("item/started", "t2", { item: { type: "userMessage", id: "u", content: [{ type: "text", text: "Try again" }] } })
      expect(tr.activity).toHaveLength(1)
      all.push(...tr.endTurn())
      expect(deltas(all)).toBe(
        "▸ Subagent subagent started\n✗ Subagent subagent failed in 0s · 1 tool: Build broke\n" +
        "▸ Subagent subagent started: Try again\n• Subagent subagent still running when the turn ended (after 0s)\n",
      )
    })

    test("an agent known only from parent signals is said to be still running at the end of the turn", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      const parts = tr.handle("item/started", { ...base(), item: { type: "subAgentActivity", id: "s1", kind: "started", agentThreadId: "kid", agentPath: "worker" } })
      expect(deltas(parts)).toBe("")
      parts.push(...tr.endTurn())
      expect(deltas(parts)).toBe("▸ Subagent worker started\n• Subagent worker still running when the turn ended (after 0s)\n")
      expect(tr.activity).toEqual([])
      tr.handle("item/completed", { ...base(), item: { type: "subAgentActivity", id: "s9", kind: "completed", agentThreadId: "kid" } })
      expect(tr.endTurn()).toEqual([])
    })

    test("a finished spawn snapshot waits for the child's replayed turn: one start, one finish", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      const all: any[] = []
      all.push(...tr.handle("item/started", { ...base(), item: spawnStart }))
      all.push(...tr.handle("item/completed", { ...base(), item: { ...spawnDone, agentsStates: { kid: { status: "completed", message: "snapshot" } } } }))
      const child = (method: string, params: any) => all.push(...tr.noteChildEvent("kid", method, { threadId: "kid", turnId: "kt", ...params }))
      child("turn/started", { turn: { id: "kt" } })
      child("item/started", { item: { type: "commandExecution", id: "c", command: "/usr/bin/grep -r secret-value ." } })
      expect(tr.activity[0].lastAction).toBe("Bash: grep")
      child("turn/completed", { turn: { id: "kt", status: "completed", durationMs: 2000, items: [{ type: "agentMessage", id: "m", text: "final answer" }] } })
      all.push(...tr.endTurn())
      expect(deltas(all)).toBe("▸ Subagent subagent started (gpt-6-luna): Count files\n✓ Subagent subagent completed in 2s · 1 tool: final answer\n")
    })

    test("a parent-confirmed end whose child turn end is late is an end, not 'still running'", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      const all: any[] = []
      all.push(...tr.noteChildEvent("kid", "turn/started", { threadId: "kid", turnId: "kt", turn: { id: "kt" } }))
      all.push(...tr.handle("item/completed", { ...base(), item: { type: "subAgentActivity", id: "s", kind: "completed", agentThreadId: "kid", agentPath: "fixer" } }))
      expect(tr.activity).toHaveLength(1)
      all.push(...tr.endTurn())
      expect(deltas(all)).toBe("▸ Subagent fixer started\n✓ Subagent fixer completed in 0s\n")
    })

    test("a child's new turn ends the followed task and starts a fresh one", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      const all: any[] = []
      const child = (method: string, turnId: string, params: any) => all.push(...tr.noteChildEvent("kid", method, { threadId: "kid", turnId, ...params }))
      child("turn/started", "t1", { turn: { id: "t1" } })
      child("item/started", "t1", { item: { type: "commandExecution", id: "c", command: "ls" } })
      child("turn/started", "t2", { turn: { id: "t2" } })
      expect(tr.activity).toMatchObject([{ tools: 0 }])
      child("turn/completed", "t1", { turn: { id: "t1", status: "completed" } })
      child("turn/completed", "t2", { turn: { id: "t2", status: "completed" } })
      expect(deltas(all)).toBe(
        "▸ Subagent subagent started\n• Subagent subagent ended in 0s · 1 tool\n" +
        "▸ Subagent subagent started\n✓ Subagent subagent completed in 0s\n",
      )
    })

    test("live actions use Codex's command parse, never arguments; agent paths become names", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      tr.handle("item/started", { ...base(), item: { type: "subAgentActivity", id: "s", kind: "started", agentThreadId: "kid", agentPath: "/root/count_src" } })
      const action = (item: any) => {
        tr.noteChildEvent("kid", "item/started", { threadId: "kid", turnId: "kt", item: { type: "commandExecution", id: String(Math.random()), ...item } })
        return tr.activity[0].lastAction
      }
      const wrapped = '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Get-Content x --token=abc"'
      expect(action({ command: wrapped, commandActions: [{ type: "read", command: "Get-Content x", name: "x", path: "x" }] })).toBe("Read: x")
      expect(action({ command: wrapped, commandActions: [{ type: "listFiles", command: "ls src", path: "\\\\host\\share\\src" }] })).toBe("List: src")
      expect(action({ command: wrapped, commandActions: [{ type: "unknown", command: "git log --secret=1" }] })).toBe("Bash: git")
      expect(action({ command: wrapped, commandActions: [] })).toBe("Bash: powershell.exe")
      expect(tr.activity[0].label).toBe("count_src")
    })

    test("a subagent's reports about its own subagent are that grandchild's fallback end", () => {
      const tr = new TurnTranslator({ threadId: THREAD, now: () => 0 })
      const all: any[] = []
      const child = (method: string, item: any) => all.push(...tr.noteChildEvent("kid", method, { threadId: "kid", turnId: "kt", item }))
      all.push(...tr.noteChildEvent("kid", "turn/started", { threadId: "kid", turnId: "kt", turn: { id: "kt" } }))
      child("item/started", { type: "collabAgentToolCall", id: "sp", tool: "spawnAgent", status: "inProgress", receiverThreadIds: [], prompt: "Dig deeper", agentsStates: {} })
      child("item/completed", { type: "collabAgentToolCall", id: "sp", tool: "spawnAgent", status: "completed", receiverThreadIds: ["gk"], prompt: null, agentsStates: { gk: { status: "running", message: null } } })
      child("item/completed", { type: "collabAgentToolCall", id: "w", tool: "wait", status: "completed", receiverThreadIds: ["gk"], agentsStates: { gk: { status: "completed", message: "found it" } } })
      all.push(...tr.noteChildEvent("kid", "turn/completed", { threadId: "kid", turnId: "kt", turn: { id: "kt", status: "completed" } }))
      all.push(...tr.endTurn())
      expect(deltas(all)).toBe(
        "▸ Subagent subagent started\n▸ Subagent subagent started: Dig deeper\n✓ Subagent subagent completed in 0s\n✓ Subagent subagent completed in 0s: found it\n",
      )
    })

    test("a spawn that failed without an agent says so", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const parts = tr.handle("item/completed", { ...base(), item: { type: "collabAgentToolCall", id: "x", tool: "spawnAgent", status: "failed", receiverThreadIds: [], prompt: "Do it", agentsStates: {} } })
      expect(deltas(parts)).toBe("✗ Subagent couldn't start: Do it\n")
    })
  })

  describe("dynamicToolCall (shown, not executed)", () => {
    test("emits provider-executed card and result from probe Turn 2 shapes", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      const started = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: {
          type: "dynamicToolCall",
          id: "exec-dyn-1",
          namespace: null,
          tool: "oc_echo",
          arguments: { text: "hi" },
          status: "inProgress",
          contentItems: null,
          success: null,
          durationMs: null,
        },
      })
      expect(started).toEqual([
        {
          type: "tool-input-start",
          id: "exec-dyn-1",
          toolName: "oc_echo",
          providerExecuted: true,
          dynamic: true,
          title: "oc_echo",
        },
        { type: "tool-input-end", id: "exec-dyn-1" },
        {
          type: "tool-call",
          toolCallId: "exec-dyn-1",
          toolName: "oc_echo",
          input: JSON.stringify({ text: "hi" }),
          providerExecuted: true,
          dynamic: true,
        },
      ])

      const completed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 12,
        item: {
          type: "dynamicToolCall",
          id: "exec-dyn-1",
          namespace: null,
          tool: "oc_echo",
          arguments: { text: "hi" },
          status: "completed",
          contentItems: [
            { type: "inputText", text: 'echo:{"text":"hi"}' },
            { type: "inputImage", imageUrl: "data:image/png;base64,abc" },
          ],
          success: true,
          durationMs: 11,
        },
      })
      expect(completed).toEqual([
        {
          type: "tool-result",
          toolCallId: "exec-dyn-1",
          toolName: "oc_echo",
          result: 'echo:{"text":"hi"}\n[image]',
          isError: false,
          providerExecuted: true,
          dynamic: true,
        } as any,
      ])

      // Namespaced + failed dynamic tool
      const failed = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 20,
        item: {
          type: "dynamicToolCall",
          id: "exec-dyn-2",
          namespace: "opencode",
          tool: "question",
          arguments: {},
          status: "failed",
          contentItems: [{ type: "inputText", text: "User cancelled" }],
          success: false,
          durationMs: 5,
        },
      })
      const call = failed.find((p) => p.type === "tool-call") as any
      const res = failed.find((p) => p.type === "tool-result") as any
      expect(call.toolName).toBe("opencode.question")
      expect(call.providerExecuted).toBe(true)
      expect(res.isError).toBe(true)
      expect(res.result).toBe("User cancelled")
    })
  })

  describe("other items & notifications", () => {
    test("translates imageView, imageGeneration, contextCompaction, review mode, reroute, and warnings", () => {
      const tr = new TurnTranslator({ threadId: THREAD })

      const imgView = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 1,
        item: { type: "imageView", id: "iv-1", path: "/home/alice/shot.png" },
      })
      expect((imgView[0] as any).toolName).toBe("read")
      expect((imgView[3] as any).result).toBe("/home/alice/shot.png")

      const imgGen = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 2,
        item: {
          type: "imageGeneration",
          id: "ig-1",
          status: "completed",
          revisedPrompt: "a cat",
          failure: null,
          savedPath: "/home/alice/cat.png",
          generationId: "gen-1",
          result: "ok",
        },
      })
      expect((imgGen[0] as any).toolName).toBe("image_generation")
      expect((imgGen[3] as any).result).toBe("/home/alice/cat.png")
      expect((imgGen[3] as any).isError).toBe(false)

      const compact = tr.handle("item/started", {
        ...base(),
        startedAtMs: 3,
        item: { type: "contextCompaction", id: "cc-1" },
      })
      // Shown when it starts (a long compaction must not look frozen), then once when it ends.
      expect((compact[1] as any).delta).toBe("Compacting context…\n")
      const compacted = () => tr.handle("item/completed", {
        ...base(),
        completedAtMs: 4,
        item: { type: "contextCompaction", id: "cc-1" },
      })
      expect((compacted()[1] as any).delta).toBe("Context compacted\n")
      expect(compacted()).toEqual([])

      const reviewIn = tr.handle("item/started", {
        ...base(),
        startedAtMs: 5,
        item: { type: "enteredReviewMode", id: "rev-1", review: "PR #12" },
      })
      expect((reviewIn[1] as any).delta).toBe("Entered review mode: PR #12\n")

      const reviewOut = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 6,
        item: { type: "exitedReviewMode", id: "rev-2", review: "Done" },
      })
      expect((reviewOut[1] as any).delta).toBe("Exited review mode: Done\n")

      const reroute = tr.handle("model/rerouted", {
        ...base(),
        fromModel: "gpt-6.2-sol",
        toModel: "gpt-6-luna",
        reason: "highRiskCyberActivity",
      })
      expect((reroute[1] as any).delta).toBe("Model rerouted from gpt-6.2-sol to gpt-6-luna (highRiskCyberActivity)\n")

      // Warning with null threadId accepted, other threadId rejected
      const warn = tr.handle("warning", { threadId: null, message: "Config deprecated" })
      expect((warn[1] as any).delta).toBe("Warning: Config deprecated\n")
      expect(tr.handle("warning", { threadId: OTHER_THREAD, message: "Other thread" })).toEqual([])
    })
  })

  describe("errors", () => {
    test("handles retrying error notification as progress and fatal error notification/item as error part", () => {
      const tr = new TurnTranslator({ threadId: THREAD })

      const retrying = tr.handle("error", {
        ...base(),
        willRetry: true,
        error: { message: "Transient 502", codexErrorInfo: null, additionalDetails: null, misalignment: null },
      })
      expect(retrying.map((p) => p.type)).toEqual(["reasoning-start", "reasoning-delta", "reasoning-end"])
      expect((retrying[1] as any).delta).toBe("Retrying: Transient 502\n")

      // Open text block before fatal error -> closes text first
      tr.handle("item/agentMessage/delta", { ...base(), itemId: "m-err", delta: "partial" })
      const fatal = tr.handle("error", {
        ...base(),
        willRetry: false,
        error: { message: "Upstream failure", codexErrorInfo: null, additionalDetails: null, misalignment: null },
      })
      expect(fatal.map((p) => p.type)).toEqual(["text-end", "error"])
      expect((fatal[1] as any).error).toBeInstanceOf(Error)
      expect((fatal[1] as any).error.message).toBe("Upstream failure")

      // Error item deduplicated across started + completed
      const itemErr = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: { type: "error", id: "err-item-1", message: "Sandbox crashed" },
      })
      expect(itemErr.map((p) => p.type)).toEqual(["error"])
      expect((itemErr[0] as any).error.message).toBe("Sandbox crashed")
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 2,
          item: { type: "error", id: "err-item-1", message: "Sandbox crashed" },
        }),
      ).toEqual([])
    })
  })

  describe("interleaved items & delta ordering", () => {
    test("keeps concurrent commandExecution buffers isolated and closes open blocks cleanly on switch", () => {
      const tr = new TurnTranslator({ threadId: THREAD })

      // Reasoning -> Text (without completed yet) -> Tool 1 -> Tool 2 interleaved -> Tool 1 done -> Text completed late
      const p1 = tr.handle("item/reasoning/summaryTextDelta", {
        ...base(),
        itemId: "r-a",
        delta: "Thinking",
        summaryIndex: 0,
      })
      expect(p1.map((p) => p.type)).toEqual(["reasoning-start", "reasoning-delta"])

      const p2 = tr.handle("item/agentMessage/delta", { ...base(), itemId: "t-a", delta: "Running commands" })
      expect(p2.map((p) => p.type)).toEqual(["reasoning-end", "text-start", "text-delta"])

      const p3 = tr.handle("item/started", {
        ...base(),
        startedAtMs: 1,
        item: { type: "commandExecution", id: "c-1", command: "echo one", cwd: "/tmp", status: "inProgress", commandActions: [] },
      })
      expect(p3.map((p) => p.type)).toEqual(["text-end", "tool-input-start", "tool-input-end", "tool-call"])

      tr.handle("item/started", {
        ...base(),
        startedAtMs: 2,
        item: { type: "commandExecution", id: "c-2", command: "echo two", cwd: "/tmp", status: "inProgress", commandActions: [] },
      })

      tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "c-1", delta: "one-" })
      tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "c-2", delta: "two-" })
      tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "c-1", delta: "done" })
      tr.handle("item/commandExecution/outputDelta", { ...base(), itemId: "c-2", delta: "done" })

      const c2Res = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 3,
        item: { type: "commandExecution", id: "c-2", command: "echo two", cwd: "/tmp", status: "completed", aggregatedOutput: null, exitCode: 0, durationMs: 5 },
      })
      expect((c2Res[0] as any).result.output).toBe("two-done")

      const c1Res = tr.handle("item/completed", {
        ...base(),
        completedAtMs: 4,
        item: { type: "commandExecution", id: "c-1", command: "echo one", cwd: "/tmp", status: "completed", aggregatedOutput: null, exitCode: 0, durationMs: 6 },
      })
      expect((c1Res[0] as any).result.output).toBe("one-done")

      // Late completed for t-a does not re-emit text or text-end
      expect(
        tr.handle("item/completed", {
          ...base(),
          completedAtMs: 5,
          item: { type: "agentMessage", id: "t-a", text: "Running commands" },
        }),
      ).toEqual([])
    })
  })

  describe("filtering & unknown methods", () => {
    test("ignores notifications for other threads, other turns, and unknown methods", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })

      expect(
        tr.handle("item/agentMessage/delta", { threadId: OTHER_THREAD, turnId: TURN, itemId: "m-1", delta: "nope" }),
      ).toEqual([])
      expect(
        tr.handle("item/agentMessage/delta", { threadId: THREAD, turnId: OTHER_TURN, itemId: "m-1", delta: "nope" }),
      ).toEqual([])
      expect(tr.handle("turn/moderationMetadata", { ...base(), metadata: {} })).toEqual([])
      expect(tr.handle("thread/tokenUsage/updated", { ...base(), tokenUsage: {} })).toEqual([])
      expect(tr.handle("unknown/future/event", { ...base(), foo: "bar" })).toEqual([])
      expect(tr.finish()).toEqual([])
    })

    test("accepts any turnId when turnId option is omitted", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      expect(
        tr.handle("item/agentMessage/delta", { threadId: THREAD, turnId: OTHER_TURN, itemId: "m-1", delta: "ok" }),
      ).toEqual([
        { type: "text-start", id: "m-1" },
        { type: "text-delta", id: "m-1", delta: "ok" },
      ])
    })
  })

  describe("finish()", () => {
    test("closes open text or reasoning blocks and flushes queued progress; idempotent", () => {
      const tr = new TurnTranslator({ threadId: THREAD })
      tr.handle("item/agentMessage/delta", { ...base(), itemId: "m-open", delta: "hello" })
      tr.handle("thread/compacted", base())

      const closed = tr.finish()
      expect(closed.map((p) => p.type)).toEqual(["text-end", "reasoning-start", "reasoning-delta", "reasoning-end"])
      expect((closed[0] as any).id).toBe("m-open")
      expect((closed[2] as any).delta).toBe("Context compacted\n")
      expect(tr.finish()).toEqual([])

      // Also closes open reasoning block
      tr.handle("item/reasoning/textDelta", { ...base(), itemId: "r-open", delta: "hmm", contentIndex: 0 })
      expect(tr.finish()).toEqual([{ type: "reasoning-end", id: "r-open" }])
      expect(tr.finish()).toEqual([])
    })
  })

  describe("malformed params never throw", () => {
    test("safely ignores null, primitives, arrays, circular objects, and missing fields", () => {
      const tr = new TurnTranslator({ threadId: THREAD, turnId: TURN })
      const circular: Record<string, unknown> = {}
      circular.self = circular

      const badInputs: Array<[string, unknown]> = [
        ["item/started", null],
        ["item/started", undefined],
        ["item/started", "not-an-object"],
        ["item/started", 42],
        ["item/started", []],
        ["item/started", {}],
        ["item/started", { threadId: THREAD, item: null }],
        ["item/started", { threadId: THREAD, item: { type: "commandExecution" } }],
        ["item/started", { threadId: THREAD, item: { type: "mcpToolCall", id: "circ", server: "s", tool: "t", arguments: circular } }],
        ["item/completed", { threadId: THREAD, item: { type: "reasoning", id: "r-bad", summary: "not-array", content: 123 } }],
        ["item/completed", { threadId: THREAD, item: { type: "fileChange", id: "fc-bad", changes: "nope", status: 99 } }],
        ["item/agentMessage/delta", { threadId: THREAD, itemId: 123, delta: null }],
        ["turn/plan/updated", { threadId: THREAD, plan: "not-an-array", explanation: 123 }],
        ["error", { threadId: THREAD, error: null, willRetry: "yes" }],
        ["warning", { threadId: 123, message: null }],
      ]

      for (const [method, params] of badInputs) {
        expect(() => tr.handle(method, params)).not.toThrow()
      }
      expect(() => tr.finish()).not.toThrow()
    })
  })
})
