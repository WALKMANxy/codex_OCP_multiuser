// A scriptable stand-in for `codex app-server` (stdio JSONL), used by the tests.
//
// Env:
//   FAKE_SCENARIO  path to a JSON scenario (optional)
//   FAKE_LOG       path to append every received message as JSONL (optional)
//
// Scenario shape:
//   { userAgent?, codexHome?, exitOnStart?, handlers?: { [method]: { before?, turn?, reply?, result?, error?, steps? } },
//     turns?: [ steps[] ]   // one entry consumed per turn/start, in order
//     steers?: [ steps[] ] } // one entry consumed per turn/steer
// Steps: { notify: { method, params } } | { request: { method, params } } (waits for the answer)
//        | { sleep: ms } | { waitFile: path } (until it exists) | { complete: "completed" | "interrupted" | "failed", error? } | { exit: code }
//        | { waitInterrupt: true } (pauses until turn/interrupt arrives)
// Strings "$THREAD" and "$TURN" in params are replaced with the current ids.
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { basename } from "node:path"

const scenario = process.env.FAKE_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8")) : {}
if (scenario.exitOnStart !== undefined) process.exit(scenario.exitOnStart)
const log = (entry) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n")
}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n")

let nextServerId = 0
const waiting = new Map()
let threadSeq = 0
let turnSeq = 0
const turns = [...(scenario.turns ?? [])]
const steers = [...(scenario.steers ?? [])]
const threads = new Map()

const fill = (value, ctx) => {
  if (typeof value === "string") return value.replaceAll("$THREAD", ctx.thread ?? "").replaceAll("$TURN", ctx.turn ?? "")
  if (Array.isArray(value)) return value.map((part) => fill(part, ctx))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)]))
  return value
}

async function runSteps(steps, ctx) {
  for (const step of steps ?? []) {
    if (step.notify) send({ method: step.notify.method, params: fill(step.notify.params ?? {}, ctx) })
    else if (step.request) {
      const id = nextServerId++
      const answer = new Promise((r) => waiting.set(id, r))
      send({ id, method: step.request.method, params: fill(step.request.params ?? {}, ctx) })
      if (!step.request.background) await answer
    } else if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep))
    else if (step.waitFile) while (!existsSync(step.waitFile)) await new Promise((r) => setTimeout(r, 10))
    else if (step.waitInterrupt && !ctx.interrupted) await new Promise((r) => (ctx.interruptWaiter = r))
    else if (step.complete) {
      send({ method: "turn/completed", params: { threadId: ctx.thread, turn: { id: ctx.turn, status: step.complete, error: step.error ?? null, items: [] } } })
    } else if (step.exit !== undefined) process.exit(step.exit)
  }
}

async function handle(msg) {
  const thread = msg.params?.threadId
  const current = threads.get(thread)
  const custom = scenario.handlers?.[msg.method]
  if (custom) {
    await runSteps(custom.before, current ?? { thread })
    // turn: the steps run as a turn of their own (as a compaction does), which turn/interrupt reaches.
    const ctx = custom.turn ? { thread, turn: `turn-${++turnSeq}`, interrupted: false, interruptWaiter: null } : current ?? { thread }
    if (custom.turn) threads.set(thread, ctx)
    if (custom.error) send({ id: msg.id, error: custom.error })
    else if (custom.reply !== false) send({ id: msg.id, result: fill(custom.result ?? {}, ctx) })
    if (custom.turn) send({ method: "turn/started", params: { threadId: thread, turn: { id: ctx.turn, status: "inProgress", error: null, items: [] } } })
    await runSteps(custom.steps, ctx)
    if (custom.turn && threads.get(thread) === ctx) threads.delete(thread)
    return
  }
  switch (msg.method) {
    case "initialize":
      send({ id: msg.id, result: { userAgent: scenario.userAgent ?? "fake/0.174.0 (test)", codexHome: scenario.codexHome ?? process.env.CODEX_HOME, platformFamily: "test", platformOs: "test" } })
      return
    case "thread/start":
    case "thread/resume": {
      const prefix = scenario.homeThreadIds ? `${basename(process.env.CODEX_HOME)}-` : ""
      const id = msg.method === "thread/resume" ? thread : `${prefix}thread-${++threadSeq}`
      send({ id: msg.id, result: { thread: { id, ephemeral: !!msg.params.ephemeral, status: { type: "idle" } }, model: msg.params.model ?? "gpt-test", reasoningEffort: null } })
      return
    }
    case "turn/start": {
      const ctx = { thread, turn: `turn-${++turnSeq}`, interrupted: false, interruptWaiter: null }
      threads.set(thread, ctx)
      send({ id: msg.id, result: { turn: { id: ctx.turn, status: "inProgress", error: null, items: [] } } })
      send({ method: "turn/started", params: { threadId: ctx.thread, turn: { id: ctx.turn, status: "inProgress", error: null, items: [] } } })
      await runSteps(turns.shift() ?? [{ complete: "completed" }], ctx)
      if (threads.get(thread) === ctx) threads.delete(thread)
      return
    }
    case "turn/steer":
      if (!current || msg.params.expectedTurnId !== current.turn) {
        send({ id: msg.id, error: { code: -32600, message: "no active turn matching expected turn" } })
        return
      }
      send({ id: msg.id, result: { turnId: current.turn } })
      await runSteps(steers.shift() ?? [], current)
      return
    case "turn/interrupt":
      send({ id: msg.id, result: {} })
      if (current && msg.params.turnId === current.turn) {
        current.interrupted = true
        current.interruptWaiter?.()
        current.interruptWaiter = null
      }
      return
    case "model/list":
      send({ id: msg.id, result: { data: scenario.models ?? [], nextCursor: null } })
      return
    case "account/read":
      send({ id: msg.id, result: scenario.account ?? { account: { type: "chatgpt", email: "alice@example.com", planType: "plus" }, requiresOpenaiAuth: true } })
      return
    case "thread/compact/start": {
      // Like Codex: the compaction runs as a turn of its own.
      const turn = `turn-${++turnSeq}`
      send({ id: msg.id, result: {} })
      send({ method: "turn/started", params: { threadId: thread, turn: { id: turn, status: "inProgress", error: null, items: [] } } })
      send({ method: "thread/compacted", params: { threadId: thread, turnId: turn } })
      send({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "completed", error: null, items: [] } } })
      return
    }
    default:
      send({ id: msg.id, result: {} })
  }
}

let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    log(msg)
    if (msg.id !== undefined && !msg.method) {
      const w = waiting.get(msg.id)
      if (w) {
        waiting.delete(msg.id)
        w(msg)
      }
      continue
    }
    if (msg.id === undefined) continue // client notification (initialized)
    handle(msg).catch((err) => process.stderr.write(String(err) + "\n"))
  }
})
process.stdin.on("end", () => process.exit(0))
