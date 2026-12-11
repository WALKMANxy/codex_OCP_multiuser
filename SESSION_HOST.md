# Session host: a Codex chat that is always reachable

Goal: a Codex chat in OpenCode stays reachable while work runs. You can always type, ask "is
everything okay?" without interrupting, stop the current answer without losing background work,
and get a hung command out of the way. Nothing is refused or silently killed while background
work runs. This is phase 5 of the Claude plugin's session host design, done with Codex's own
primitives.

## 1. What the Codex app-server gives us (probes, codex-cli 0.174.0, 12 Dec 2026)

The only signed-in profile (`~/.codex`) had no weekly quota left, so the probes ran the real
`codex app-server` binary against a scratch `CODEX_HOME` whose model provider is a local fake of
the Responses API (a scripted model: it emits the `exec_command` / `write_stdin` calls a real
model would). Everything between the model and the client (turns, tools, unified exec, steer,
interrupt, background terminals, sample, fork) is Codex's own code. Scripts and logs:
`D:\coding\wt\probes\codex` (not part of the repo).

| # | Probe | Result |
|---|---|---|
| A | `turn/steer` during a foreground `exec_command` (25 s, yield 30 s) | Accepted in 4 ms. Read at the next tool boundary: after the command returned (27 s), as a `userMessage` item, then the model's next request. |
| B | `turn/steer` during an empty `write_stdin` poll (yield 120 s) of a background session | Accepted at once, read only when the poll returned (the process exited 28 s later). A steer never cuts a poll short. |
| C | `exec_command` longer than its yield (10–30 s on Windows) | Returns a session ID and the process **keeps running** (a background terminal). Its `commandExecution` item stays `inProgress` until the process exits, also after the turn ends; `item/completed` then arrives outside any turn. Empty polls emit no item. |
| D | `turn/interrupt` while a background terminal runs | Turn `interrupted` in 11 ms; **the terminal keeps running** (listed, finished, wrote its marker). |
| E | `turn/interrupt` during a foreground `exec_command` | Turn ends in 3 ms; **the command is not killed**: it becomes a background terminal and finishes. Codex's Stop is already Claude's "spare interrupt" plus "background". |
| F | A message while only a background terminal runs (turn over) | `turn/start` works at once; the terminal goes on. Codex never starts a turn by itself when a terminal ends. |
| G | `thread/unsubscribe` while a terminal runs | Thread stays loaded, terminal survives. |
| H | The app-server exits (stdin closed, as the plugin's idle stop does) | **The background terminal dies** (its marker never appears). |
| I | `thread/backgroundTerminals/list` / `terminate` | List shows `itemId`, `processId`, `command`, `cwd`. Terminate during a model's poll: `terminated: true`, the item completes `failed` (exit -1) and the poll returns at once; the turn goes on. |
| J | `thread/sample` `{expectedTurnId, allowInProgressTurn: true, prompt}` during a running turn | Answered in ~50–80 ms (fake model) from the **live** context: history, the running command's yield output, the in-flight poll and Codex's `<command_sessions>` note. Same prompt cache key as the thread. Not added to the thread (the next main request has no trace of it; `thread/turns/list` unchanged). Main turn untouched. Tools are offered: a sample that calls one returns `text: null`. |
| J | `thread/sample` edge cases | Idle thread: `expectedTurnId` must be the latest finished turn ("sample source turn must be the latest finished turn"). In-progress turn without `allowInProgressTurn`: "sample source must be idle". Not loaded: "requires a loaded source"; after `thread/resume` it works. |
| K | `thread/fork` `{ephemeral: true}` of a running thread | Works in ~60 ms, sees the live state; a turn on it answers. Heavier than a sample (a full turn with tools). |
| L | A response with a function call, then (3 s later) a message | Codex runs the call while the response still streams: the message item starts while the command is in the foreground. `thread/tokenUsage/updated` for that request comes only once its tool calls returned (or yielded at 10 s). `backgroundTerminals/list` already lists a command in its foreground window (1 s in). |

No native "side question" or "background this" request exists besides these. Other methods
found: `thread/shellCommand` (a user shell command, unsandboxed), `thread/queue/*`,
`thread/inject_items`, `turn/settings/update`, `thread/backgroundTerminals/clean`.

**Consequences**
- A Codex command can never hold the model for more than its yield (≤ 30 s): longer work turns
  into a background terminal by itself. What can hold Codex is the model *polling* a terminal
  (`write_stdin`, up to 5 min per poll), and a steered message waits for that poll.
- Stop (`turn/interrupt`) never kills commands, so it is always safe: the answer ends, commands
  run on. The user's next message starts a new turn at once (F).
- What kills background work is the plugin itself: the server manager stops an app-server 10
  minutes after the last lease is released (H), i.e. 10 minutes after the turn that started a
  dev server or a long test ended.
- `/btw` maps to `thread/sample`: native, cheap (same cache), sees the live turn, never part of
  the conversation.

## 2. What the plugin did before (0.1.3)

- **Send now while a turn runs**: `turn/steer`; the OpenCode step ends at the next point the
  message can be placed (handover). A command still running in the background counts as an
  open tool for the whole turn, so the handover waited its full 30 s for it, and a Code Mode
  step (OpenCode tool calls) waited up to ~7.5 minutes and then marked the still-running
  command "didn't report its end".
- **Queued messages**: delivered after the turn, start a new turn.
- **Stop**: `turn/interrupt`; if Codex doesn't confirm in 10 s the turn is abandoned and the
  app-server stopped when nobody else uses it.
- **Background terminals**: invisible. At the turn's end their tool call was left without a
  result; nothing showed they were running; 10 minutes later the idle app-server was stopped
  and they died with it.
- **Watchdog**: none (nothing is killed for silence; nothing is shown either).
- **`/btw`**: not supported (sent to Codex as a normal message).

## 3. Design

### 3.1 Background commands
- **Shown as running, not stuck**: once Codex moves on past a command (it reports the
  request's usage, which it does only once the request's tool calls returned (L), or a steer
  is delivered, or the turn ends), a command still running gets its tool result at once: the
  output so far and "still running in the background". It no longer holds a steer's handover
  or a Code Mode step. When it ends within the same turn, a line says so.
- **Kept alive**: a chat's Codex thread with running commands holds a lease on its app-server,
  so the idle stop never kills them. Tracked from `commandExecution` items (started, completed,
  output) and reconciled with `thread/backgroundTerminals/list` (at the turn's end and every
  minute while any run). The lease goes when the last one ends.
- **Running now** lists them next to subagents (command, elapsed, time since last output) with a
  **Stop** button: `thread/backgroundTerminals/terminate`. Stopping one frees a model that polls
  it (probe I).
- Reset keeps the old thread's commands running and listed until they end; deleting the chat
  stops them (nothing could reach them any more).

### 3.2 Stop and hung work
- **Stop** stays `turn/interrupt`: commands keep running (D, E) and stay in Running now. This
  is Codex's "move it out of the way": the answer ends at once, the command goes on.
- If Codex doesn't confirm the stop in 10 s, the turn is abandoned as before; the app-server is
  then stopped only if nobody uses it, and running commands count as users unless the server
  doesn't answer at all (a hung server isn't kept for them).
- **Hung command**: a command can't hold Codex (C); a model polling a hung one is freed by
  Stop (answer ends, command lives) or by Running now's Stop (command ends, answer goes on).

### 3.3 Ask without interrupting
- A message `/btw <question>` goes to `thread/sample` and is never part of the conversation:
  - **send now during a turn**: answered from the live turn (`allowInProgressTurn`); the answer
    shows in the running reply as soon as it comes, quoting the question. When OpenCode later
    delivers the message, it is not sent to Codex and not answered twice.
  - **as a normal message** (idle chat, or queued): answered as a local reply, from the
    thread's latest finished turn (resumed first when it isn't loaded).
  - next to other messages delivered together: those go to Codex, the `/btw` is answered
    beside them.
- The prompt asks for a short plain-text answer without tools; a sample that tried a tool gets
  a hint to ask normally.

### 3.4 Watchdog
- A turn with no Codex event for 10 minutes (no approval or OpenCode tool pending) gets a notice
  in the reply: what is running (commands, time since output) and how to get Codex back (`/btw`,
  Stop keeps commands, Running now stops one). Nothing is killed for silence.

## 4. Phases

Each phase: its own commit on `feat/session-host`, tests that fail on the old code.

1. Probes and this doc. Done.
2. Background commands shown as running (translator). Done.
3. Background commands kept alive (server lease) and in Running now with Stop. Done.
4. `/btw` via `thread/sample`. Done.
5. Silence notice. Done.

6. Review (fresh reviewer on `dev..HEAD`): six findings. Fixed with tests: commands were marked
   "background" on a reasoning or message item that can come while they're in the foreground
   (now: the request's usage, probe L); a hung app-server was kept forever by tracked commands;
   Stop waited up to 20 s per unanswered side question; deleting a chat stopped its commands
   before its turn (a command started in between was missed); a thread loaded only for a side
   question stayed subscribed. Not a bug (probed): a command in its foreground window is already
   in Codex's list, so the minute check doesn't drop it.

Verified end to end with the plugin's own `CodexBridge` and `ServerManager` against the real
`codex app-server` 0.174.0 (fake model provider, `D:\coding\wt\probes\codex\e2e-bridge.ts`):
a command yielding at 10 s shows as running in the background and in Running now, an idle `/btw`
and a send-now `/btw` are answered by `thread/sample`, the app-server outlives its 3 s idle time
while the command runs, Running now's Stop ends it, and the idle stop then goes ahead. Not
verified with a real model: the only signed-in profile had no quota left.

## 5. Known limits
- A steered message still waits for a running `write_stdin` poll (up to 5 min): Codex reads
  steers only at tool boundaries. `/btw` answers meanwhile; Stop frees Codex at once.
- Subagent threads' own background terminals are not tracked (they live in their own threads).
- The GUI's Running now Stop button is in `src/gui.tsx`; the shipped bundle (`dist`) needs a
  build to include it.
- "Codex moved on" is read from the request's usage report. A provider that reports no usage
  leaves a command shown as running until a steer is delivered or the turn ends.
- A `/btw` queued behind another message that OpenCode delivers as one new turn (not a
  continuation) is not answered: only a turn's latest message starts it.
- A real model may still try a tool for a side question despite the prompt; the reply then says
  so (`thread/sample` returns no text).
