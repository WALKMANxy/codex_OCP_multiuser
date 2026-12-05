# codex_OCP_multiuser: design plan

OpenCode 2 plugin that serves the Codex CLI (`codex app-server`) as OpenCode providers, one per Codex account (profile), at parity with the two sibling plugins:
- **Claude multiuser** (`claude_OCP_multiuser`, v0.4.0), called **C** below.
- **Antigravity ACP** (`opencode-antigravity-acp_471`, v0.3.0), called **A** below.

Sources: the siblings' code (file:line refs are against their current `dev` HEAD), the protocol bindings generated from codex-cli 0.174.0 (`.reference/ts`, `.reference/ts-exp` with `--experimental`), the official app-server docs, and a live probe (`.reference/probe-notes.md`, gitignored).

Status: phase 1 (research + design). Nothing is implemented yet.

---

## 0. Summary of decisions

| # | Decision | Why |
|---|---|---|
| D1 | One long-lived `codex app-server` (stdio) per profile, multiplexing threads | Codex hosts many threads per process; ~0.6-0.9 s startup paid once, not per chat. |
| D2 | Never use or start the daemon (`app-server daemon`, `proxy`) | It belongs to the desktop app; attaching would replay our approvals to it and tie our turns to its restarts. |
| D3 | The default Codex home is the built-in first profile; extra accounts get their own `CODEX_HOME`; every server is checked against `initialize.result.codexHome` | User decision; native account isolation; the check catches env leaks. |
| D4 | Login through app-server `account/login/start` (`chatgpt`, `chatgptDeviceCode`, `apiKey`) | No TTY scraping (unlike C's `auth.ts`); the plugin never touches `auth.json`. |
| D5 | One persistent Codex thread per (profile, OpenCode session), resumed by id | Cost parity: only the new user message is sent per turn. |
| D6 | Thread settings are fixed at `thread/start`; per-turn overrides only when the user changes something | Avoids cache misses; `turn/start` overrides are sticky anyway. |
| D7 | Approvals arrive as JSON-RPC server requests and go to `ctx.permission.assert` with `codex.*` actions; default `codex.* -> ask` agent rule | Same model as C and A; stdio is a trusted channel, so no anti-spoof relay tool. |
| D8 | `approvalsReviewer: "user"` always | `auto_review` / `guardian_subagent` would run hidden model calls. |
| D9 | "OpenCode tools" through **dynamic tools** (`dynamicTools` + `item/tool/call`), no loopback MCP relay in v1 | Same stdio channel, no listening port, persisted with the thread, fixed tool prefix = cache friendly. |
| D10 | A native `turn/steer` for a message sent while a turn runs | Codex supports it natively (the desktop app migrated its follow-up queue to steer). |
| D11 | Models and efforts from `model/list` per profile; context window learned from `thread/tokenUsage/updated` | The catalog is account-dependent and changes often; no context window in `model/list`. |
| D12 | Usage reported per step from the **last** model request; rate limits from `account/rateLimits/updated` pushes | Same rule as C (avoid compaction storms); no polling needed. |
| D13 | Title and compaction answered locally; no hidden turns | AGENTS.md cost rule; C does the same (`src/index.ts:513-576`). |
| D14 | Plugin code never writes into the default home; only `codex` does. Plugin data lives in its own folder; a method allowlist blocks config-writing RPCs | AGENTS.md rule; the home is shared with the desktop app and CLI. |
| D15 | Coexist with the desktop app and CLI as one more independent Codex process; rely on Codex's own cross-process locking; never take over a thread another process holds | That is how Codex's own TUI, `exec` and the desktop daemon already share one home. |
| D16 | Plugin threads stay visible in the desktop history, named after the OpenCode chat | Hiding them would need ephemeral threads, which cannot be resumed (cost parity). |

---

## 1. What carries over from the siblings

| Module (new) | Source | Verdict | Note |
|---|---|---|---|
| `src/app-server-client.ts` | A `src/acp-client.ts:536-1078` (transport part) | Copy, then adapt | NDJSON framing, pending map, timeouts/abort, stderr ring + `redactSecrets`, `taskkill /T /F`, `dispose`. Fix: async write-failure detection (A ignores it), generic `onNotification(method, params)` (A drops all but `session/update`, `:762-765`), no `jsonrpc` field, server ids start at `0`. |
| `src/registry.ts` | C `src/registry.ts` | Copy, then adapt | Lock (`:699-777`), atomic write (`:779-835`), 3-tier merge (`:910-1049`), path guards (`:414-554`), `chatDefaults` (`:89-103`, `:635-655`). Change: file name, reserved ids, built-in default profile, default-home guards, `CLAUDE_CONFIG_DIR` -> `CODEX_HOME`. |
| `src/private-fs.ts`, `src/debug-stream.ts` | C | Copy verbatim | Owner-only atomic writes; secret/email/home-path redaction (`debug-stream.ts:36-43`). |
| `src/codex-binary.ts` | C `src/claude-binary.ts` | Adapt | PATH search, `.cmd` unwrap and quoting guards (`:614-638`), foreign-env scrub list (`:76-97`). |
| `src/index.ts` | C `src/index.ts` | Adapt | `Plugin.define` (`:262`), provider transform (`:405-431`), `aisdk` `sdk`/`language` hooks (`:482-503`), `model.request` headers (`:504-512`), `context`/`title`/`compaction` hooks (`:513-576`), event subscription (`:1134-1164`), RPC (`:873-1132`), registry `fs.watch` (`:824-871`), generation token in model settings (`:99-100`, `:382-402`). |
| `src/code-mode.ts` (tool snapshot) | C `src/code-mode.ts` | Adapt | Tool snapshot + signature (`:86-106`), native-shadow list (`:20-38`), steer/result extraction (`:156-231`), `insertDefaultAsk` (`:404-424`). Drop `approve`/`use_browser`/MCP config files. |
| `src/codex-bridge.ts` | C `src/claude-bridge.ts` | Rewrite, lift helpers | C is one `claude -p` per turn. Keep: session-map JSON store (`:650-738`), handoff (`:901-1083`), compaction digest (`:574`), foreign-tool flattening (`:1198`), attachment saver (`:814-874`), local status replies (`:2773-2791`), chat-defaults locking (`:1547-1575`, `:1707-1726`), the multi-step relay machinery (`:2817-3015`). |
| `src/item-translator.ts` | C `src/stream-translator.ts` (output side), A `src/native-tool-map.ts` | Rewrite input side | Keep the output contract: provider-executed `tool-*` parts, text/reasoning blocks, progress lines, last-call usage. |
| `src/question-bridge.ts` | A `src/question-bridge.ts` | Adapt | Codex `request_user_input` -> OpenCode `question` tool. |
| `src/usage.ts` | C `src/usage.ts:299-530` | Keep pattern, rewrite source | Cache + generation + `peek` + live overlay; source becomes `account/rateLimits/read` + pushes. |
| `src/auth.ts` | C `src/auth.ts:537-985` | Keep job state machine, rewrite driver | States `starting -> awaiting_browser -> verifying -> succeeded/failed/cancelled`; no PTY, no code paste (device code shows a code instead). |
| `src/rpc.ts`, `src/gui.tsx` | C `src/rpc.ts`, `src/gui.tsx` | Adapt (~70 % generic) | Pill, popover, Manage, Add/Remove dialogs, login card, Settings, slash commands. |
| `src/cli.ts` | C `src/cli.ts` | Adapt | `add/login/list/status/remove/shim`; shim exports `CODEX_HOME`. |
| `src/mcp-relay.ts` | C + A merged | Not in v1 | Keep in reserve (see §7). If ever needed: C's version plus A's `Origin -> 403` and token clearing on `stop()`. |
| Build (`vite*.ts`, `tsconfig.json`, scripts) | C | Copy | Same GUI bundle (`dist/gui-experimental.cjs`, tracked) and zero-dep CLI. |

Not carried over: C's Chrome indicator and `use_browser`, C's `approve` relay tool and anti-spoof matching (`claude-bridge.ts:1929-2052`), C's `/usage` text parsing, C's PTY login fallback, A's WSL runner/distro machinery, A's warm spare and LRU (`session-bridge.ts:1155-1273`), A's per-quota-group cooldowns.

---

## 2. Process model

- **One app-server per profile**, spawned lazily on first need (turn, usage read, login, model list).
  - Spawn: `codex app-server --listen stdio:// --disable daemon_auto_start`, `shell:false`, `windowsHide:true`, `detached` on POSIX (A `acp-client.ts:559-565`).
  - Handshake: `initialize {clientInfo:{name:"opencode_codex_multiuser",title,version}, capabilities:{experimentalApi:true, requestAttestation:false, optOutNotificationMethods:[...]}}`, then the `initialized` notification.
  - Opt out of noise: `turn/moderationMetadata`, `remoteControl/status/changed`, `thread/realtime/*`, `fuzzyFileSearch/*`, `fs/changed`, `rawResponse*`.
  - Do not declare `requiredHumanApproval`, `requestAttestation` or `explicitGatewayOauth`.
- **Why not per chat:** startup is ~0.6-0.9 s (probe) plus ~0.7 s `thread/start` and ~1 s MCP startup; per-chat processes also multiply MCP servers and memory.
- **Why not the daemon:** see §3b. The probe confirmed plain `app-server` runs in-process (`thread/loaded/list` was empty).
- **Idle shutdown:** dispose the process after 10 min with no active turn, no pending server request, no pending dynamic tool call and no login job. The next use respawns and resumes threads lazily.
- **Threads stay subscribed** while the OpenCode session is open; `thread/unsubscribe` on `session.deleted` or after 30 min idle, so the server can unload (default `thread_unload_delay_secs` = 60 s after the last subscriber).
- **Crash handling:** fail in-flight turns with an error part, mark all thread handles "needs resume", respawn on next use. Backoff after 3 crashes in 60 s.
- **Several OpenCode plugin instances** (one per location) can each start a server for the same profile. Different threads are fine. The same thread in two processes is handled like the desktop case (§3b): Codex's per-thread writer lock decides, and the loser shows a local status instead of retrying. If phase 3 shows Codex does not lock, add a per-thread lease file in the plugin data folder (`O_EXCL` + pid + stale check, like C's registry lock).

---

## 3. Profiles and accounts

### 3a. Profiles
- **Built-in default profile** (id `codex-default`, shown as "Codex" plus the account email), always first:
  - Home = the `CODEX_HOME` OpenCode inherited (if the user set one for Codex), else `~/.codex`. The server is started with that value set explicitly and checked against `initialize.result.codexHome`.
  - Not stored in the registry's `profiles` list; it cannot be removed or disabled. `removeProfile` rejects its id and the GUI shows no Remove button.
  - Uses the user's own Codex config as is (plugins, MCP servers, memories, web search, project trust): same behaviour and cost as their Codex CLI.
- **Onboarding** when the default home is missing, or `account/read` returns `account:null`:
  - The provider is still listed, in a "Sign in" state; the pill opens an onboarding card, plus a one-time toast.
  - Sign-in runs through an app-server started with that home, so `codex` creates the folder and writes the login itself; plugin code never creates it.
  - Phase 2 checks, with a temporary `HOME`, that app-server creates a missing home. If it does not, fall back to `codex login`, which also creates it itself.
- **Extra profiles:** one `CODEX_HOME` per account. Default slug `codex1` -> `~/.codex1`, `codex2` -> `~/.codex2`; custom names -> `~/.codex-<slug>` (mirrors C `deriveDefaultConfigDir`, `registry.ts:353`). Stored in portable `~/` form. The plugin creates these folders (`0700`) and never writes `config.toml` in them (settings travel in RPC params).
- **Registry:** `codex-multiuser.json` in the OpenCode config dir (C `resolveRegistryPath`, `registry.ts:258-283`), format v1: `{version, profiles:[{id,name,codexHome,createdAt,updatedAt}], disabledIds, codexPath?, chatDefaults?}`.
- **Discovery:** `~/.codexN` folders (N >= 1) are auto-discovered like C's `~/.claudeN`.
- **Reserved ids:** C's list (`registry.ts:30-44`) plus `codex`, `codex-default`, `codex-cli`, `chatgpt`. Slug regex and length as C.
- **Path guards** for extra homes (C `validateProfileConfigDir`, `registry.ts:414-507`): reject roots, home and its ancestors, temp, the OpenCode config dir, other profiles, and anything overlapping the default home (realpath of deepest existing ancestor, case-insensitive on win32/darwin). The default home is never a target of create, move or delete.
- **Plugin data** lives in `<OpenCode config dir>/codex-multiuser/<profileId>/` for every profile, default or not: chat -> thread map, per-chat settings, attachments, model and context-window cache, debug logs.

### Login, status, logout
- **Login** (GUI or CLI), through the profile's app-server:
  - `account/login/start {type:"chatgpt"}` -> `{loginId, authUrl}`; the GUI shows an "Open sign-in page" link (the server hosts the localhost callback). Wait for `account/login/completed {loginId, success, error}`; timeout 5 min -> `account/login/cancel`.
  - Headless: `{type:"chatgptDeviceCode"}` -> `{verificationUrl, userCode}`.
  - API key: `{type:"apiKey", apiKey}`, passed straight through, never stored or logged by the plugin.
  - On success: invalidate usage, refresh `model/list`, bump the provider generation, `ctx.provider.reload()` (C `index.ts:696-707`).
  - The `authUrl` contains PKCE state: never log it.
- **Status:** `account/read {refreshToken:false}` -> `{account:{type,email,planType}, requiresOpenaiAuth}` (~2 s, network). Cache 30 s. The email is shown only in the GUI.
- **Logout:** `account/logout`. For the default profile the GUI first warns that this also signs out the Codex desktop app and CLI.
- **Remove** (extra profiles only): dispose the server, drop the plugin data, delete the home only if the user opts in (C `assertSafeToDeleteConfigDir`, `registry.ts:513-554`).

### 3b. Coexistence with the Codex desktop app and CLI (default home)
Who shares the default home:
- the desktop app, through its daemon (`app-server daemon`, control socket `<home>/app-server-control/app-server-control.sock`; not running during the probe);
- the `codex` TUI (originator `codex-tui`, source `cli`), `codex exec`, IDE extensions;
- our server.

State seen in the home (file names only, never contents):
- SQLite databases in WAL mode (`state_5`, `thread_history_1`, `queue_1`, `logs_2`, `memories_*`, `goals_1`, `sqlite/codex.db`);
- rollouts (`sessions/`, `archived_sessions/`), `session_index.jsonl` + `.lock`;
- lock folders and files: `thread-writer-locks/` (empty while no thread was loaded), `project-metadata-locks/`, `.sqlite-maintenance.lock`;
- desktop state (`.codex-global-state.*`), `config.toml`, `models_cache.json`.

Design:
- **Concurrent processes:** every Codex TUI and `exec` run is already its own process on this home, next to the desktop daemon; cross-process safety (WAL, lock files) is Codex's job. Our server is one more such process. Plugin code never touches these files and never runs maintenance (`migrate-rollouts`, `migrate-nfs-db`, `rollout/compress`).
- **Daemon:** never connect (`proxy`), never start it (`--disable daemon_auto_start` on our spawn), never run `daemon *` commands. Reasons:
  - its lifecycle belongs to the desktop app (`daemon update` / `restart` would kill our turns);
  - pending approvals are replayed to other capable clients, so the desktop app could show or answer OpenCode's approvals;
  - several features are connection-scoped.
  - Cost: no live sync with the desktop app. Accepted.
- **Same thread in two processes:** `thread-writer-locks/` points to one writer per thread, enforced by Codex.
  - The plugin only resumes threads it created (its own map).
  - If `thread/resume` or `turn/start` fails because another process holds the thread (for example the user opened the OpenCode chat in the desktop app), show a local status: "This chat is open in Codex desktop or CLI. Close it there, or Reset to continue in a new thread." Never kill, steal or retry in a loop.
  - The exact error shape is checked in phase 3 with two of our own servers on a temporary extra-profile home (no turns on the default home needed).
- **Visibility (verified):** `thread/list` defaults to interactive sources. The desktop app's own threads are `source:"vscode"`, originator `Codex Desktop`; ours get `source:"vscode"` with our originator, and the local server rejects originator filters. So plugin threads appear in the desktop sidebar and in `codex resume`.
  - After the first turn, name them with `thread/name/set` (the OpenCode title) so they are recognisable. Codex writes the name.
  - Optional setting, off by default: group them in an "OpenCode" desktop section (`threadSection/create`, `thread/section/move`).
  - No ephemeral threads for chats: they cannot be resumed.
- **Continued elsewhere:** before a turn on a resumed thread, compare the newest turn id (`thread/turns/list`, newest first, limit 1) with the one we recorded. If it changed, add a progress line "Continued in Codex since your last message; Codex has that context." OpenCode's transcript will not show those turns.
- **Deleting an OpenCode chat** only forgets the mapping; the Codex thread stays. A setting, off by default, archives it with `thread/archive`.
- **Config:** read only through `config/read`. The client's method allowlist (§11) blocks every config-writing RPC. Per-process overrides are in-memory only; keep them to `--disable daemon_auto_start`.
- **Account changes by the desktop app or CLI** (sign-out, switch): on `account/updated` or an `unauthorized` turn error, re-read `account/read`; if the account changed, bump the provider generation and show it in the popover. The plugin never refreshes tokens itself (`refreshToken:false`).
- **Shared limits:** the popover shows account-wide rate limits, including desktop usage.
- **Background work from the user's config** (for example memory consolidation) is Codex's own behaviour, the same as in their CLI. The plugin does not override it; the README says so.

---

## 4. Models, efforts, limits

- **Catalog:** `model/list {includeHidden:false}` per profile (13 ms, local) after the first spawn; cached in plugin storage for 6 h and refreshed after login. Before any spawn, use the last cached list, else a tiny static fallback (`gpt-6.2-sol`).
  - Observed (Plus account): `gpt-6.2-sol` (default), `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-luna`.
- **Variants = `supportedReasoningEfforts`** per model (`low, medium, high, xhigh, max`, plus `ultra` on most). Default variant = `defaultReasoningEffort`. Sent as `effort` on `thread/start`, and on `turn/start` only when it changes.
  - `ultra` = "maximum reasoning with automatic task delegation" (spawns Codex subagents, more usage); offered as a labelled variant (§13).
- **Capabilities:** `input` from `inputModalities` (`text`, `image`), plus `pdf` handled as a file path (see §10). `tools:true`.
- **Context limit:** `model/list` has none. Use `modelContextWindow` from the first `thread/tokenUsage/updated` (gpt-6-luna: 258400), stored per model; seed 258400 until learned. Output limit: 128k placeholder (not used for billing).
- **Cost:** `cost: []` (subscription), as C.
- **Fast mode:** `serviceTiers:[{id:"priority",name:"Fast"}]` ("2x speed, increased usage"). Per-chat toggle in the popover, sent as `serviceTier`. Off by default (§13).
- **Reasoning summaries:** send `summary:"auto"` on `thread/start`. The probed config had `model_reasoning_summary:"none"`, which shows no reasoning at all.

---

## 5. Turn mapping

### Request flow
1. `doStream` reads `x-opencode-session-id`, `-request-kind`, `-agent`, `-variant` headers (C `index.ts:504-512`, `claude-bridge.ts:2328-2332`).
2. `title` / `compaction` -> local answer. `generate` -> one ephemeral thread on the selected model (user-initiated, no hidden turn).
3. Resolve the thread: in-memory handle, else stored id -> `thread/resume {threadId, excludeTurns:true}`, else `thread/start`.
4. `turn/start {threadId, input, clientUserMessageId, ...changedOverrides}`; the response gives the `turnId` immediately.
5. Stream notifications filtered by `threadId` (and child threads, §7) until `turn/completed`.

### Items and events -> OpenCode stream parts
All parts carry `providerMetadata[profileId].codexMultiuser = true` (C marker pattern).

| Codex | OpenCode parts |
|---|---|
| `item/agentMessage/delta` (+ `item/started`/`completed` `agentMessage`) | `text-start` / `text-delta` / `text-end` keyed by `itemId`. `phase:"commentary"` and `"final_answer"` both become text. |
| `item/reasoning/summaryTextDelta`, `summaryPartAdded`, `textDelta` | `reasoning-start` / `reasoning-delta` / `reasoning-end`; a part boundary adds a blank line. |
| `commandExecution` | Provider-executed `bash` card: input `{command, cwd, description}` at `item/started`; `outputDelta` buffered (cap 30k like C); `tool-result {output, exitCode, durationMs}` at `item/completed`; `declined`/`failed` -> `isError`. `commandActions` of type `read`/`search`/`listFiles` can map to `read`/`grep`/`list` cards (A `native-tool-map.ts`). |
| `fileChange` | Provider-executed `apply_patch` card with `changes[{path, kind, diff}]`; status `declined`/`failed` -> `isError`. Keep the item in a per-turn map: the approval request has only `itemId`. |
| `mcpToolCall` | Provider-executed `<server>_<tool>` card; `result.content` / `error.message`. |
| `dynamicToolCall` | Not a card: this is an OpenCode tool call (§7). |
| `webSearch` | Provider-executed `websearch` card from `query` / `action`. |
| `turn/plan/updated {explanation, plan[{step,status}]}` | Provider-executed `todowrite` card (`pending`/`inProgress`/`completed` -> OpenCode todo statuses). |
| `plan` item / `item/plan/delta` (Plan mode) | Text; the final `item/completed` plan is authoritative. |
| `collabAgentToolCall`, `subAgentActivity` | Reasoning progress lines (C `stream-translator.ts:520-617`), queued while a text block is open. |
| `imageView` | `read` card with the path. `imageGeneration` -> card with the saved path. |
| `contextCompaction` | Progress line "Context compacted". |
| `enteredReviewMode` / `exitedReviewMode` | Progress line. |
| `userMessage`, `hookPrompt` | Ignored (echo of our input). |
| `error {willRetry:true}` | Progress line "Retrying...". |
| `turn/completed {status:"failed", error}` | `usageLimitExceeded` / `rateLimitExceeded` -> local text with reset time from the last rate-limit snapshot (C `claude-bridge.ts:2214-2232`); `contextWindowExceeded` -> suggest `/codex-compact`; others -> `error` part. |
| `turn/completed {status:"interrupted"}` | Finish `stop`; dangling cards settled as "Interrupted" (C `stream-translator.ts:275-301`). |
| `model/rerouted`, `warning`, `configWarning` | Progress line (rerouted) or debug log. |
| `mcpServer/startupStatus/updated {status:"failed"}` | One warning line per thread. |
| `turn/diff/updated`, `thread/settings/updated`, `thread/status/changed` | State only (settings cache, busy flag, `waitingOnApproval` for the pill). |
| `turn/moderationMetadata`, `item/autoApprovalReview/*` | Opted out / ignored. |

### Usage
- `thread/tokenUsage/updated` arrives once per model request with `total` (thread cumulative) and `last` (that request).
- Per OpenCode step: `inputTokens.total = last.inputTokens` (includes cached), `cacheRead = last.cachedInputTokens`, `cacheWrite = last.cacheWriteInputTokens`, `noCache = input - cached`; `outputTokens.total` = sum of `last.outputTokens` over the step's requests, `reasoning` = sum of `reasoningOutputTokens`.
- Context size for OpenCode = the last request's input, as C does (`claude-bridge.ts:366-398`).
- Finish part `{type:"finish", finishReason:{unified:"stop"|"tool-calls"|"length"}, usage}`.

### Rate limits
- `account/rateLimits/updated` (pushed after every request) -> profile snapshot -> `usageChanged` RPC event.
- `account/rateLimits/read` when the popover opens (cache 60 s; ~1.3 s).
- Display `primary` (5 h window) and `secondary` (weekly) `usedPercent` + `resetsAt`, credits, plan type, and the count of `rateLimitResetCredits` (display only; never consume automatically).

---

## 6. Cost parity

- **Thread per chat:** the map `OpenCode sessionID -> {threadId, lastTurnId}` lives in the plugin data folder (`<OpenCode config dir>/codex-multiuser/<profileId>/sessions.json`, never in a Codex home) with read-merge-write (C `claude-bridge.ts:650-692`). Threads are persistent so they survive restarts; `generate` uses `ephemeral:true`.
- **Only the new user message is sent.** Full history goes in only on a handoff: the first Codex turn of a chat that already has turns from another model (C `hasUnseenForeignAssistantHistory`, `claude-bridge.ts:901-925`, text handoff capped at 16k, `:965-1013`).
  - Later option: `thread/inject_items` to seed foreign history as items instead of text.
- **Fixed at `thread/start`** (one cache prefix per chat): `model`, `effort`, `summary`, `cwd`, `sandbox`, `approvalPolicy`, `approvalsReviewer:"user"`, `dynamicTools`, `serviceTier`, `developerInstructions` (only a short, constant orchestrator note when OpenCode tools are on), no `baseInstructions`.
- **OpenCode's own system prompt is dropped** (`input.system = []`, C `index.ts:521-553`): Codex brings its own instructions and AGENTS.md handling.
- **What invalidates or adds to the prompt cache:**
  - Model change: new prefix, plus a one-time model-switch instruction from Codex.
  - Dynamic tool set: fixed per thread, so it cannot drift mid-chat (see §7).
  - Plan mode on/off (`collaborationMode`): swaps developer instructions. Only on an explicit switch.
  - Approval/sandbox change: Codex appends a permissions developer message (`include_permissions_instructions`). Small, only on an explicit switch.
  - `cwd` change: new environment context. Only if the OpenCode session directory changes.
  - Effort, summary and service tier are request parameters, not prompt text: expected to keep the cache. **Verify in phase 3** with a cheap probe (cached tokens before/after).
- **Compaction:** Codex auto-compacts on its own limit. OpenCode's compaction is answered locally with a digest (C `buildCompactionSummary`, `claude-bridge.ts:574`), no model call. `/codex-compact` maps to `thread/compact/start` (user-initiated).
- **Steering:** a user message that arrives while our turn is running (in practice: alongside dynamic tool results, C `code-mode.ts:174-184`) -> `turn/steer {threadId, expectedTurnId, input}`. If the turn is not steerable (`activeTurnNotSteerable`, e.g. review or compaction) -> queue and `turn/start` after `turn/completed`. No supersede-by-interrupt like the siblings: cheaper, nothing is thrown away.
- **Interrupt:** `abortSignal`, `session.execution.interrupted` / `.failed` -> `turn/interrupt {threadId, turnId}`; pending server requests answered `cancel`; open OpenCode permission prompts withdrawn (C `cancelPermission`, `index.ts:333-344`).
- **No hidden calls:** no warmup turns, no title model calls, no guardian reviewer, no automatic reset-credit use.

---

## 7. Approvals and modes

### Modes (popover grid, 4 cells: Ask, Auto, Full access, Plan)
| OpenCode mode | `sandbox` | `approvalPolicy` | Notes |
|---|---|---|---|
| **Ask** | `workspace-write` | `untrusted` | Every edit and every command not allowed by the user's Codex rules prompts, whatever the model requests (see "Why Ask is `untrusted`"). |
| **Auto** (default) | `workspace-write` | `on-request` | Codex's own default agent mode: edits and commands inside the workspace run in the sandbox without prompts; anything beyond asks. |
| **Full access** | `danger-full-access` | `never` | No prompts, no sandbox (parity with the siblings' `bypassPermissions`). Warning colour in the GUI. |
| **Plan** | `read-only` | `on-request` | Plus `collaborationMode {mode:"plan", settings:{model, reasoning_effort, developer_instructions:null}}` (built-in plan instructions). |

- OpenCode's `plan` agent forces Plan unless the user picked a mode (C `claude-bridge.ts:2402-2406`).
- New chats take `chatDefaults` until the first primary turn (C `:1547-1575`).
- Mode switches send `sandboxPolicy` + `approvalPolicy` on `turn/start` only when the mode or sandbox readiness changes (sticky overrides, cache parity). A switch to a `workspace-write` mode (Auto, Ask) reads the user's `sandbox_workspace_write` once (`config/read`), as `sandbox: "workspace-write"` does at thread start.

#### Why Ask is `untrusted` (user decision, 2026-12-05)
Ask used to be `read-only` + `on-request`. Live, a small model ran a write command without requesting escalation; the sandbox blocked it and no OpenCode prompt ever appeared, because under `on-request` the model decides when to ask. Ask now prompts before every edit and every command not known to be safe, whatever the model does, like Ask in the Claude and Antigravity plugins. From the codex-rs sources (`exec_policy.rs`, `safety.rs`, `tools/orchestrator.rs`, `tools/sandboxing.rs`) and live runs on codex-cli 0.174.0:
- **Commands:** under `UnlessTrusted`, every command that no exec-policy rule allows needs approval. Codex 0.174 has no built-in safe-command list any more, so only the user's own Codex rules skip the prompt. Live, even `Get-ChildItem -Name` asked. OpenCode's saved "Always" rules still answer repeats without a prompt.
- **Edits:** `assess_patch_safety` returns `AskUser` for `UnlessTrusted` before any writable-root check. Live, `apply_patch` sent `item/fileChange/requestApproval`.
- **Sandbox:** an approved command still runs **in the sandbox** first (`sandbox_override_for_first_attempt` only bypasses it for an explicit escalation request). Codex retries outside the sandbox only when it recognises the failure as a sandbox denial. Live with `read-only` + `untrusted`, an approved `Set-Content hello.txt` failed with "Access is denied" and was not retried. So Ask uses `workspace-write`: approved edits and commands in the workspace succeed in the sandbox, and anything outside it stays sandboxed unless Codex detects the denial and retries.
- **Live (gpt-6-luna, effort low, ephemeral thread, `workspace-write` + `untrusted`):** creating `hello.txt` sent `item/commandExecution/requestApproval`. With `accept` the file was created; with `decline` the item ended `declined` and no file existed.
- **Sandbox not ready:** Ask keeps `read-only` + `untrusted` (below). Codex can't enforce the sandbox then, so an approved write succeeds anyway, and every command still asks.

### Approval requests -> `ctx.permission.assert`
Call shape as C (`claude-bridge.ts:1929-1980`): unique `source {type:"tool", messageID:"codex-approval-<id>", id}`, `metadata.codexApprovalId` for withdrawal, `save` only for concrete values without `*`/`?`.

| Server request | Action | Resources / save | Answer |
|---|---|---|---|
| `item/commandExecution/requestApproval` `kind:"command"` | `codex.execute` | `[command]`; metadata `cwd`, `reason`, `commandActions` | allow -> `accept`; deny -> see below |
| same, with `networkApprovalContext` | `codex.network` | host | `accept` / `decline` |
| same, `kind:"writeStdin"` | `codex.stdin` | `[command]` | `accept` / `decline` |
| `item/fileChange/requestApproval` | `codex.edit` | paths from the `item/started` `fileChange`; metadata `diff`; `grantRoot` -> root | `accept` / `decline` |
| `item/permissions/requestApproval` | `codex.permissions` | requested paths / network | grant the requested set with `scope:"turn"`, or empty |
| `mcpServer/elicitation/request` (MCP tool approval) | `codex.mcp` | `server/tool` | `accept` / `decline` |
| `item/tool/requestUserInput` | none | OpenCode `question` tool (§8) | `answers` |
| `applyPatchApproval`, `execCommandApproval` (legacy v1) | as above | | not expected with v2 threads; answer `denied` |
| `account/chatgptAuthTokens/refresh`, `attestation/generate` | none | | error `-32601` (we never use external tokens) |

- **Outcomes** (C semantics): resolve -> `accept`. Reject with `Tool.Error` (deny rule or feedback) -> `decline`, the turn continues; feedback text is sent with `turn/steer`. Plain reject -> `cancel` (Codex declines and interrupts the turn).
- OpenCode "Always" is handled by OpenCode's saved rules; we always answer per request and never use `acceptForSession` / exec-policy amendments (no state hidden in Codex).
- `serverRequest/resolved` for a request we still show (turn ended or interrupted) -> withdraw the OpenCode prompt.
- Agent transform: `insertDefaultAsk(permissions, "codex.*")` (C `code-mode.ts:413-424`, `index.ts:465-481`).
- Requests are checked: the `threadId` must belong to this profile's known threads and the `itemId` must be a started item.

### Windows sandbox
- `windowsSandbox/readiness` returned `ready` on the default home. A new `CODEX_HOME` may need `windowsSandbox/setupStart` (unknown, phase 5).
- The popover shows "Sandbox not ready" with a Set up button; until then Auto falls back to Ask (fail closed, as A's mode sync, `session-bridge.ts:3609-3628`).
- Verified live (codex-cli 0.174.0): with readiness `notConfigured`, a write under a `readOnly` policy succeeds; with `ready` it is denied. So while not ready, Ask stays `read-only` + `untrusted` and Plan also uses `approvalPolicy: "untrusted"` (every command not known to be safe asks).

---

## 8. "OpenCode tools"

### Dynamic tools (chosen) vs loopback MCP relay
| | Dynamic tools | MCP relay (siblings) |
|---|---|---|
| Channel | Same stdio (`item/tool/call` server request) | Loopback HTTP + bearer token |
| Attack surface | None new | Listening port, token handling |
| Config | `thread/start.dynamicTools` (per thread) | `mcp_servers` in config: per process (`-c`) or per thread `config` (unverified) |
| Persistence | Stored in the rollout, restored on `thread/resume` | Re-registered per spawn |
| Cache | Fixed per thread = stable prefix; `deferLoading` keeps rarely used tools out of the prefix | MCP tools may be deferred behind tool search |
| Changing the set mid-chat | Not possible (`thread/resume`/`fork` take no `dynamicTools`) | Possible, but changes the prefix |
| Status | Experimental API | Stable |

**Decision:** dynamic tools, in one namespace `{type:"namespace", name:"opencode", tools:[...]}`. The relay stays in reserve if dynamic tools regress.

- **Tool set:** C's snapshot logic (`code-mode.ts:86-106`), minus tools Codex has natively (`read`, `write`, `edit`, `bash`, `grep`, `glob`, `list`, `webfetch`, `websearch`, `todowrite`, `apply_patch`). Typical set: `question`, `task` (OpenCode subagents on any model), `execute` (Code Mode), `skill`, OpenCode MCP tools.
- **Frozen per thread:** the switch and the tool snapshot apply at thread start. Changing the switch mid-chat shows "applies after Reset". Calls to tools that later disappeared are answered `success:false`.
- **Call flow** (C relay machinery, `claude-bridge.ts:2817-3015`):
  1. `item/tool/call {callId, namespace, tool, arguments}` arrives.
  2. Emit `tool-input-start/delta/end` + non-provider-executed `tool-call` (id = `callId`), then `finish {unified:"tool-calls"}`; the Codex turn keeps running; later notifications are buffered.
  3. OpenCode runs the tool with its own permissions, then calls `doStream` with the result.
  4. `extractToolResultsFromPrompt` (C `code-mode.ts:215-231`) matches `callId`; reply `{contentItems:[{type:"inputText",text}|{type:"inputImage",imageUrl}], success}`; attach the new stream and flush the buffer.
  - `toolChoice:"none"` (step limit) -> answer `success:false` at once.
  - Ask and Plan: a relayed call to a tool that can change state or run things (anything but `question` and `skill`, so `task`, `execute` and MCP tools included) first goes to `ctx.permission.assert` with action `codex.tool` and the tool name as resource (covered by the default `codex.* -> ask` rule); a decline answers `success:false`. Auto and Full access relay at once.
  - Unknown: whether app-server times out a long pending `item/tool/call` (a subagent can run for minutes). Test in phase 6.
- **Questions:** two paths, both end in OpenCode's `question` UI.
  - The model calls the `opencode.question` dynamic tool.
  - Codex's own `item/tool/requestUserInput {questions[{id,header,question,options,isOther,isSecret}]}` (Plan mode) -> emitted as a `question` tool call (A `question-bridge.ts`), answered `{answers:{[id]:{answers:[...]}}}`. Secret answers are never logged.
- **Subagents:**
  - OpenCode subagents through the `task` dynamic tool (real child sessions, any model).
  - Codex-native subagents (`collabAgentToolCall`, `ultra` effort) run inside Codex: progress lines only. Their child threads' notifications and approvals are routed to the parent chat via `receiverThreadIds` / `agentThreadId`.

---

## 9. GUI, settings, commands

Carry over from C's `gui.tsx` (with `codex` naming, provider check by registry membership instead of C's `claude*` prefix fallback, `gui.tsx:123`):
- **Composer pill** (`ComposerPill`, C `gui.tsx:3446-3507`): mode label, quota circle icon from the weekly/5 h max, tone for busy / waiting on approval / sign-in / error.
- **Popover:** status + profile + plan chip; sign-in card (link or device code, cancel); 4-cell mode grid; **OpenCode tools** switch (tool count, "applies after Reset" hint); **Fast** switch; quota card (5 h + weekly bars, resets, credits, reset-credit count, Refresh); Sandbox readiness line (Windows); buttons Reset chat, Add profile, Manage.
- **Manage window:** profile list (auth badge from `account/read`, plan, Reveal folder, Use, Sign in / Sign out, Remove), plus **Settings: defaults for new chats** (OpenCode tools, mode, Fast, Remember my last choice; C `gui.tsx:1909-2040`).
- **Add / Remove dialogs:** as C (`gui.tsx:2338-2756`); sign-in method: browser / device code / API key.
- **Slash commands:** `/codex-add-profile [name]`, `/codex-profiles`, `/codex-reset`, `/codex-usage`, `/codex-compact` (new, `thread/compact/start`). Later: `/codex-review` (`review/start`).
- **Dropped:** Chrome line, 400k auto-compact chip, `/usage` activity footer (no Codex equivalent).
- **CLI** `codex-multiuser`: `add`, `login` (app-server login, prints the URL or device code), `list`, `status [--usage]`, `remove`, `shim` (script that exports `CODEX_HOME` and runs `codex`).

---

## 10. Attachments

- **Images:** save to `<OpenCode config dir>/codex-multiuser/<profileId>/attachments/<sha256(session)>/` (C `attachmentDirFor`, `claude-bridge.ts:838-874`; never inside a Codex home) and send `{type:"localImage", path}`. Data URLs only if saving fails. Removed on `session.deleted`.
- **PDFs and other files:** no native PDF input (`inputModalities` = text, image). Save the file and add "Attached file: <path>" to the text; Codex reads it with its tools.
- **Text file parts:** inline up to 32k characters, else saved and referenced by path.
- `read-only` and `workspace-write` sandboxes restrict writes, not reads, so Codex can read the attachment folder. Verify on the Windows sandbox in phase 8.

---

## 11. Security

- **Credentials:** never read `auth.json`; account data only through `account/read`. API keys pass through once. `authUrl`, device codes and tokens are redacted in logs (C `debug-stream.ts:36-43`).
- **Env per profile:** start from `process.env`, scrub `CODEX_HOME`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `CODEX_ACCESS_TOKEN`, `CODEX_REMOTE_TOKEN`, `AZURE_OPENAI_*` (case-insensitive on Windows, A `acp-client.ts:458-492`), then set `CODEX_HOME` to the profile home (the inherited value is read first, only to locate the default home).
- **Isolation check:** kill the server and fail if `initialize.result.codexHome` is not the profile folder.
- **No listening ports** in v1 (dynamic tools). If the relay returns: per-chat bearer token, `timingSafeEqual`, Host check, `Origin -> 403`, body cap, revoke on reset/delete/profile removal.
- **Path validation** as §3a; reserved ids; the default home is never a target of create, move or delete.
- **No writes to the default home by plugin code:** all plugin files go to the plugin data folder. A test runs the plugin against a fake default home and asserts the plugin created or changed nothing in it.
- **Method allowlist:** the client only sends what the plugin needs: `initialize`, `thread/start|resume|read|turns/list|name/set|unsubscribe|compact/start|archive`, `turn/start|steer|interrupt`, `model/list`, `account/read|login/start|login/cancel|logout|rateLimits/read`, `config/read`, `collaborationMode/list`, `windowsSandbox/readiness`, and `threadSection/create` + `thread/section/move` only behind their setting. Anything else (`config/value/write`, `config/batchWrite`, `plugin/*`, `marketplace/*`, `experimentalFeature/enablement/set`, `memory/reset`, `thread/delete`, `remoteControl/*`, ...) throws before it is written. Unit test.
- **Spawn:** `shell:false`, prompts never in argv, `.cmd` shims unwrapped with C's guards (`claude-binary.ts:614-638`), process tree killed on dispose.
- **Approvals:** `approvalsReviewer:"user"` always; server requests checked against known threads and items; unknown server methods answered `-32601` (fail closed, A `acp-client.ts:768-817`).
- **Version gate:** require a minimum codex-cli version (from `initialize.result.userAgent`); experimental fields can change between releases.

---

## 12. Risks and unknowns

| Risk | Plan |
|---|---|
| Experimental API (`dynamicTools`, `collaborationMode`, `requestUserInput`, `thread/queue/*`) changes | Version gate; regenerate bindings and diff on every CLI update; keep a hand-trimmed `src/protocol.ts`. |
| Does effort / summary / tier / approval change keep the cache? | Measure in phase 3 with a 4-turn probe on the smallest model. |
| Context window unknown until the first turn | Seed 258400; learn per model; persist. |
| New `CODEX_HOME` needs Windows sandbox setup | Check `windowsSandbox/readiness` per profile; Set up button; fail closed to Ask. |
| Bundled plugins/MCP servers auto-installed into a new home raise the token baseline | Measure the "pong" baseline on a fresh profile; consider `disabledPluginIds` as a setting. |
| Pending `item/tool/call` timeout for long OpenCode subagents | Test; if it times out, keep the relay as fallback. |
| Same thread opened by the desktop app, the CLI or a second OpenCode window | Codex's writer lock; local status, never take over. Error shape verified in phase 3; lease file as fallback. |
| Plugin threads clutter the desktop sidebar | Named after the OpenCode chat; optional "OpenCode" section. |
| The desktop app switches or signs out the shared account | `account/updated` / `unauthorized` -> re-read and show; provider generation bump. |
| app-server may not create a missing default home during onboarding | Phase 2 test with a temporary `HOME`; fallback `codex login`. |
| The user's full config raises the default profile's baseline (~20.7k tokens for "pong") | Same as their Codex CLI; stated in the README, not overridden. |
| Codex child-thread approvals routing | Track `collabAgentToolCall.receiverThreadIds`; test with `ultra`. |
| One server crash hits all chats of a profile | Lazy respawn + resume; crash backoff. |
| `thread/resume` on a thread created by an older CLI (`historyMode` legacy) | Handle `deprecationNotice`; always `excludeTurns:true`. |

---

## 13. Decisions taken (user, 2026-12-05)

- **Default home:** the default `~/.codex` is the first profile when present; if absent, onboarding signs in there (§3a). Coexistence as §3b: separate app-server process, plugin threads visible in the desktop history (accepted), the daemon is never touched. Plugin data lives outside the default home.
- **Modes:** Ask, Auto, Full access, Plan (§7). Auto = Codex's default (sandboxed `workspace-write`, asks beyond); Full access = no prompts, no sandbox.
- **Extra-profile folders:** mirror C: `~/.codex1`, `~/.codex2`, `~/.codex-<name>`.
- **No copying** of MCP servers, skills or AGENTS.md into new profiles.
- **Fast:** popover switch, off by default. **`ultra`:** offered as a variant.
- **OpenCode tools:** on by default for new chats; fixed per thread; toggling applies after Reset, and the UI says so.
- **Mid-turn messages:** join the running turn with native `turn/steer`.
- Defaults taken without a separate question: plugin threads are named after the OpenCode chat; the "OpenCode" desktop section is off by default; deleting an OpenCode chat does not archive the Codex thread.

---

## 13b. Sibling follow-ups (not in this repo)

- The user wants **native steering as a new setting** in the Claude multiuser and Antigravity plugins later: a message sent while a turn runs joins that turn instead of superseding it (today C interrupts, `claude-bridge.ts:2384-2385`; A interrupts, `session-bridge.ts:3374-3378`).
- Track it there; this repo never edits the sibling folders.

---

## 14. Phased implementation

Each phase ends green on `bun test` and `npx tsc --noEmit`, and is committed separately.

**Test backbone (phase 0):** `test/fake-app-server.mjs`, a Node script spawned with `process.execPath` that speaks NDJSON both ways and replays scripted scenarios: notifications, server requests, and assertions on client requests. Fixtures are built from the probe shapes. Plus C's mocked plugin `ctx` (`test/plugin-reload.test.ts`) and temp homes. The real `codex` is never used in unit tests.

| Phase | Scope | Tests |
|---|---|---|
| 0 | Scaffold: package.json, tsconfig, vite configs, `private-fs`, `debug-stream`, `src/protocol.ts`, fake server | Fake server self-test |
| 1 | `app-server-client.ts`, `codex-binary.ts`, env build, version gate, `codexHome` check, idle shutdown, crash backoff | Framing (split UTF-8, overflow), id matching, server requests, write failure, exit, kill |
| 2 | `registry.ts`, built-in default profile + onboarding, extra profiles, `auth.ts` (login/status/logout via app-server), plugin data folder, CLI | Registry lock/guards (default home never created/moved/deleted), onboarding with a missing home, login state machine vs fake, "no writes in the default home" test, CLI exit codes |
| 3 | Providers from `model/list`, `index.ts` wiring, method allowlist, thread map, start/resume, `turn/start`, text/reasoning/usage, interrupt, local title/compaction, thread naming, "held by another process" and "continued elsewhere" handling | Bridge turns vs fake; usage math; resume after respawn; allowlist. Live, with your OK and on a temporary extra-profile home: writer-lock behaviour with two servers, plus the cache probe on the smallest model |
| 4 | Item translation: command, file change, MCP, web search, plan/todo, subagent progress, errors and limit messages | Fixture-driven translator tests |
| 5 | Approvals and modes, `codex.*` default ask, withdrawal, Plan mode, Windows sandbox readiness | Every request type, every outcome, mode -> params |
| 6 | Dynamic tools, multi-step continuation, question bridge, `turn/steer` | Step split/resume, buffered parts, steer fallback, timeouts |
| 7 | RPC + GUI: pill, popover, quota, Manage, Settings, slash commands | RPC handler tests; manual GUI pass |
| 8 | Attachments, handoff, README, CHANGELOG, release | Attachment and handoff tests |
