// A scriptable stand-in for `codex app-server` (stdio JSONL), used by the tests.
//
// Env:
//   FAKE_SCENARIO  path to a JSON scenario (optional)
//   FAKE_LOG       path to append every received message as JSONL (optional)
//
// Scenario shape:
//   { userAgent?, codexHome?, exitOnStart?, handlers?: { [method]: { result?, error?, steps? } },
//     turns?: [ steps[] ]   // one entry consumed per turn/start, in order
//     steers?: [ steps[] ] } // one entry consumed per turn/steer
// Steps: { notify: { method, params } } | { request: { method, params } } (waits for the answer)
//        | { sleep: ms } | { complete: "completed" | "interrupted" | "failed", error? } | { exit: code }
//        | { waitInterrupt: true } (pauses until turn/interrupt arrives)
// Strings "$THREAD" and "$TURN" in params are replaced with the current ids.
import { appendFileSync, readFileSync } from "node:fs"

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
let interruptWaiter = null
const ctx = { thread: null, turn: null }

const fill = (value) => {
  if (typeof value === "string") return value.replaceAll("$THREAD", ctx.thread ?? "").replaceAll("$TURN", ctx.turn ?? "")
  if (Array.isArray(value)) return value.map(fill)
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]))
  return value
}

async function runSteps(steps) {
  for (const step of steps ?? []) {
    if (step.notify) send({ method: step.notify.method, params: fill(step.notify.params ?? {}) })
    else if (step.request) {
      const id = nextServerId++
      const answer = new Promise((r) => waiting.set(id, r))
      send({ id, method: step.request.method, params: fill(step.request.params ?? {}) })
      await answer
    } else if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep))
    else if (step.waitInterrupt) await new Promise((r) => (interruptWaiter = r))
    else if (step.complete) {
      send({ method: "turn/completed", params: { threadId: ctx.thread, turn: { id: ctx.turn, status: step.complete, error: step.error ?? null, items: [] } } })
    } else if (step.exit !== undefined) process.exit(step.exit)
  }
}

async function handle(msg) {
  const custom = scenario.handlers?.[msg.method]
  if (custom) {
    if (custom.error) send({ id: msg.id, error: custom.error })
    else send({ id: msg.id, result: fill(custom.result ?? {}) })
    await runSteps(custom.steps)
    return
  }
  switch (msg.method) {
    case "initialize":
      send({ id: msg.id, result: { userAgent: scenario.userAgent ?? "fake/0.174.0 (test)", codexHome: scenario.codexHome ?? process.env.CODEX_HOME, platformFamily: "test", platformOs: "test" } })
      return
    case "thread/start":
    case "thread/resume": {
      ctx.thread = msg.method === "thread/resume" ? msg.params.threadId : `thread-${++threadSeq}`
      send({ id: msg.id, result: { thread: { id: ctx.thread, ephemeral: !!msg.params.ephemeral, status: { type: "idle" } }, model: msg.params.model ?? "gpt-test", reasoningEffort: null } })
      return
    }
    case "turn/start": {
      ctx.thread = msg.params.threadId
      ctx.turn = `turn-${++turnSeq}`
      send({ id: msg.id, result: { turn: { id: ctx.turn, status: "inProgress", error: null, items: [] } } })
      send({ method: "turn/started", params: { threadId: ctx.thread, turn: { id: ctx.turn, status: "inProgress", error: null, items: [] } } })
      await runSteps(turns.shift() ?? [{ complete: "completed" }])
      return
    }
    case "turn/steer":
      send({ id: msg.id, result: { turnId: ctx.turn } })
      await runSteps(steers.shift() ?? [])
      return
    case "turn/interrupt":
      send({ id: msg.id, result: {} })
      if (interruptWaiter) {
        const w = interruptWaiter
        interruptWaiter = null
        w()
      }
      return
    case "model/list":
      send({ id: msg.id, result: { data: scenario.models ?? [], nextCursor: null } })
      return
    case "account/read":
      send({ id: msg.id, result: scenario.account ?? { account: { type: "chatgpt", email: "alice@example.com", planType: "plus" }, requiresOpenaiAuth: true } })
      return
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
