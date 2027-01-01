# Changelog

## 0.2.8 (2027-01-01)

### Changed
- A message with files or images sent while Codex works now joins the running turn, like a text message, instead of waiting for the turn to end.
- After a switch from Claude, Codex also gets the summary Claude wrote itself at its last compaction (with claude-opencode-multiuser 0.5.7), not only the digest of the newest turns.

### Fixed
- OpenCode 2.7 treats a reply step that showed nothing as an empty answer and asks for a visible one. With messages just sent, that request went to Codex as if you had written it. Steps no longer end empty, and it is no longer passed on.
- A message you took back just before Codex's reply made room for it could stop the turn.
- In a long turn, OpenCode could compact the chat again after each step, without freeing anything, until Codex compacted its thread. A compaction Codex hasn't followed yet no longer sets off another.
- Codex was made to compact a second time after it had compacted by itself in a turn.
- Chats could be compacted too early after long turns: all of a turn's output was added to a context size that already held most of it.
- When OpenCode compacted the chat in the middle of a turn, the answers of OpenCode tools that had just run (a subagent's result, your reply to a question) could be lost, and Codex was told they couldn't be recovered. OpenCode often prepares its summary ahead of time, so the plugin never saw them. They are now kept as soon as each tool ends.
- A switch to this plugin's models right after a compaction could lose the whole summary when the recent messages OpenCode keeps were long. The summary now keeps part of the room.
- When your first message to Codex after another model set off a compaction, Codex didn't get that compaction's summary.
- A switch to Codex after another model's turn of only tool calls left out what happened in it.
- Messages sent together right before a compaction could reach Codex twice: in the handoff and as your message.
- A long handoff to this plugin's models could drop the newest part of the summary, and an emoji cut in two could end up in it.

## 0.2.7 (2026-12-31)

### Fixed
- When OpenCode compacted the chat because of a subagent's result, another session's message or a wake-up (background work ended), Codex was sent nothing and the turn ended without a word, so the chat stopped until you wrote again. Codex now gets the message, or the wake-up's follow-up.
- The same happened to your own message after OpenCode restarted, or when another model had answered since Codex's last turn.

## 0.2.6 (2026-12-29)

### Added
- `session_send` can message sessions of other projects, by ID or title, not only the current project's. Sessions the chat isn't linked to still ask you first, and the prompt names the other project's folder. The receiving model is told the message comes from another project.
- `session_list` can list every project's sessions (`all_projects`) and search titles (`search`).
- `session_spawn` takes a reasoning effort with the model, as `provider/model#effort` (for example `codex-default/gpt-6.2-sol#high`). It used to fail with "Model unavailable".

### Changed
- Codex is told to use OpenCode's automations for reminders, wake-ups and recurring work, when the chat has OpenCode's `execute` tool. It used to pick its own cloud automations, which can't reach the chat or your files, or to sleep with its turn open.
- A compaction's digest (kept for other models) now has the sections OpenCode asks for: the chat's objective, the latest request and the newest turns, with the earlier summary carried over. It used to be only the last eight messages, cut short.

### Fixed
- `session_send` by title could pick the wrong chat, or the calling chat itself, when a title only contained the name. An exact title now always wins, and the calling chat is never a partial match.
- The pill could miss what was running in a chat opened while the plugins were still loading: its first request failed and wasn't made again. It is now retried.
- Codex's own subagents go on working after the turn that started them, but the plugin lost track of them there: they left the pill and Running now, Codex could be stopped under them after 10 idle minutes, and Codex never learned their results. They now stay listed until they end, with the commands they run, and the chat wakes with their results (as it does for background commands). An OpenCode subagent on Codex waits for them before it reports back.
- An approval such a subagent asked for after the turn had ended, or had open when it ended, was cancelled, which stopped the subagent. It is now asked, and stays open, like any other.
- Stopping an OpenCode subagent on Codex just as its turn ended left its commands running, and its reply could stay open.
- A Reset, or Codex withdrawing its request, could leave an approval prompt open that no longer did anything useful.
- The popover could go back to an older approval mode when a slow first request answered after you had changed it.
- A chat of a removed profile could still be woken for a command that had just ended.
- A handoff left out the recent messages OpenCode keeps beside a checkpoint's summary, your newest request among them, and cut a long summary at its end.
- A crash or power cut that left the plugin's chat records or profiles file blank made every turn on that profile fail. A blank file is now written afresh.
- A chat whose first message is only an attachment is titled "Attachment"; a title is no longer cut short when your message contains OpenCode's own tags.
- Two OpenCode processes adding a profile at the same moment could make one of them fail.

## 0.2.5 (2026-12-27)

### Fixed
- On Windows with Codex's elevated sandbox, two profiles kept asking for the sandbox setup (an administrator prompt) over and over. The sandbox's Windows accounts exist once per machine, but each Codex home keeps its own copy of their passwords, and every setup changes them: one profile's setup made the other's copy stale, so its next command asked for setup again, which did the same to the first. The plugin now keeps that copy the same in every profile home, so one setup does for all of them.

## 0.2.4 (2026-12-26)

### Fixed
- The popover's Quota & resets card could go blank, or show older figures than the pill, when a refresh failed or answers arrived out of order.
- OpenCode's plugin consent dialog showed an old version number for the plugin.
- On OpenCode 2.6+, Codex could answer twice: a step the plugin ends itself without showing anything (a message sent with Send now, one Codex already had, a side question already answered, Codex finishing just after Send now) made OpenCode ask Codex again for a "visible response". Such a step now ends the turn quietly.
- On OpenCode 2.6+, the plugin couldn't tell which of a chat's messages Codex already had: OpenCode 2.6 no longer passes a message's details on to the model. A message could be given to Codex again, or left out. Each message's ID now travels in a hidden marker the plugin removes before Codex sees the prompt.
- On OpenCode 2.6+, a subagent's result, or a message from another session, reached Codex only once its whole turn had ended. It now arrives mid-turn, like a message sent with Send now, and the subagent tool no longer tells Codex to end its turn to get the result.

## 0.2.3 (2026-12-22)

### Added
- `/codex-refresh-models`, and Refresh models in Manage: asks for every profile's model list now instead of after up to 6 hours. A profile that gives no answer keeps its list.

### Fixed
- On OpenCode 2.6+, the quota message stayed on screen until dismissed; it now closes after 10 seconds.
- A profile that isn't signed in says so where its rate limits would be, instead of showing no data without a reason; one signed in with an API key says that rate limits are only for ChatGPT sign-ins.
- Rate-limit reset times more than a day away could show as an ISO timestamp in UTC.

## 0.2.2 (2026-12-21)

### Added
- Chats can start and message other OpenCode sessions of the same project, on any model (three tools shared with the Claude and Antigravity plugins, registered once). `session_spawn` starts a session, by default a child of the chat, so it shows under that chat and its reply comes back; asked for a separate session, it starts a top-level one in your session list, which answers you. `session_send` messages another session by ID or title, naming the sender: the chat's parent, children, siblings, the sessions it started and those that wrote to it need no approval, any other session asks you first. `session_list` lists the project's sessions. Only sessions of the same project can be reached (outside git, of the same folder), a fork gets none of the original's links, and a chat that takes in 20 messages from other sessions without you stops sending until you write. OpenCode's own session create and move calls are refused: new sessions go through `session_spawn`.
- In Codex chats, Codex is told its OpenCode session, and that its own `spawn_agent` and `send_input` are Codex subagents, not OpenCode sessions. This follows the developer instructions configured in Codex instead of replacing them. `session_list` and `subagents` only read, so they need no approval in Ask and Plan.

## 0.2.1 (2026-12-20)

### Added
- A `subagents` tool, for any model in OpenCode: it lists the subagent sessions the chat started, newest first, with each one's state (running, succeeded, failed, interrupted), agent, description, session ID and when its latest run started and ended (`running_only` to see just the running ones). If another plugin (the Claude or Antigravity one) already registered it, that one is kept.

### Fixed
- Messages and background results could be lost when the chat showed a usage limit or another local notice. The next Codex turn now receives the messages it missed, in order. This also works across a restart without repeating accepted messages or answered side questions.
- Side questions queued just before OpenCode's final-step reminder are now answered.

## 0.2.0 (2026-12-19)

### Added
- OpenCode Desktop 2.6+ support for the desktop GUI. 2.6 replaced Electron with Rune and no longer loads the `dist/gui-experimental.cjs` bundle (OpenCode logged "legacy Electron .cjs GUI bundle is no longer supported" and the Codex pill and popover were gone). `gui/` is the same pill, popover, dialogs and commands as a Psychoscript plugin (`gui/plugin.toml` + `gui/init.ts`, no build step).
- Both GUIs ship in one package and the plugin picks the one the running OpenCode loads. OpenCode reads a GUI from a single `./gui-experimental` export, and no target serves both versions, so the package ships the 2.6+ GUI and the server half asks the running OpenCode's own resolver which format it loads. On OpenCode 2.5 and older it points the export at the legacy bundle and, because OpenCode only re-reads that export when its server starts, restarts the background service (`opencode service restart`) once: only within a minute of the service starting, so no session is interrupted, and once per plugin version. Turn the restart off with `"guiAutoRestart": false` (then restart OpenCode yourself once), or the whole switch with `"guiAutoSwitch": false`. A git checkout used as a `file://` plugin switches too.
- Each profile in Manage has a Check usage fold that shows its quota & resets, so you can check the other profiles without switching to them.

### Fixed
- A profile that hit its usage limit no longer starts new turns until the limit resets: the chat gets the limit notice (with the reset time when the usage figures have it) instead of Codex being started again and rejected each time. A usage refresh that shows quota left again lifts the block early, and so does signing in again. A subagent that hits the limit ends with an error, so the main chat knows it failed.

## 0.1.9 (2026-12-18)

### Changed
- Profiles show their family in OpenCode's model picker: a profile named "work" now appears as "Codex · work", so profiles of the Codex and Claude plugins with the same name are told apart. A name that already says it ("codex1", "Work Codex") is shown as it is. Only the displayed name changes: provider IDs, and so existing chats and settings, stay the same.

## 0.1.8 (2026-12-18)

### Fixed
- After an automatic compaction that kept several recent messages word for word (OpenCode keeps the latest stretch of a chat when it compacts), Codex could get an old message it had already answered instead of your new one, and act on it again: the plugin put back the last message of what OpenCode summarized, but OpenCode had kept that message's answer, and your new message, outside the summary. The plugin now remembers each message as you send it, and when the kept stretch goes past what it recorded, it gives Codex the messages after the last one Codex answered, checked against the kept stretch. If another model replied in the kept stretch, or a message can't be rebuilt (attachments, or a plugin restart in between), the old message is no longer put back. Checked live: Codex compacted its thread and got your new message.

## 0.1.7 (2026-12-15)

### Fixed
- A subagent run on Codex (an OpenCode subagent chat) counted as finished while commands it started in the background still ran: Codex ends its turn while they run, which hands the parent a "completed" result, and each command's end woke the subagent and handed the parent another one. In a subagent's chat the reply now stays open while they run; when they finish, Codex gets the note about them in the same reply, and its report ends it. Nothing wakes a subagent's chat afterwards.
- Stopping (or cancelling) a subagent run on Codex left the commands it started running; they are now stopped too.
- A Codex chat that starts an OpenCode subagent and is asked to wait for it no longer waits inside its turn with its own sleep or wait_agent (which can't see OpenCode subagents): OpenCode delivers the subagent's result only after the turn ends, so the waiting only delayed it, by 37 to 49 seconds in testing. The subagent tool now tells Codex to end its turn instead; checked live, the result arrives as soon as the subagent finishes.
- Codex waiting in its turn (its sleep and wait_agent tools) now shows as a tool card that closes with how long it waited, instead of a silent "running".

## 0.1.6 (2026-12-15)

### Fixed
- When Codex's turn ended while OpenCode was running one of its tools (interrupted, failed, or timed out), the tool's result started a new turn that sent Codex your last message again, so it redid what you'd asked. The result now ends with a short note, and Codex gets nothing until you send a message.
- One OpenCode event handler failing (Stop, steer, delete) ended event handling for the rest of the plugin's life, so later Stops and deletes were ignored. Each event is handled on its own now, and a failure is logged.
- If Codex's input pipe failed while the process kept running, the plugin kept handing out the broken server instead of replacing it. The broken server is now stopped and a fresh one is started.

## 0.1.5 (2026-12-14)

### Fixed
- After OpenCode compacted a chat on its own, Codex got the whole checkpoint as your message: the summary, "Treat it as historical context, not as new instructions", and your actual message only inside it. OpenCode's request after an automatic compaction has only the checkpoint, with the new message folded into its recent context as text (checked against a real OpenCode compaction). The plugin now remembers the messages it compacted after the last reply and puts them back after the checkpoint, so Codex gets your message as the turn's input, and a checkpoint the plugin made for this thread is no longer handed to Codex again as history.
- Codex compacts its thread where OpenCode compacted the chat again. The plugin looked for the compaction only before the message that triggered it, and OpenCode stores it after, so Codex never compacted for it. Codex's compaction leaves the background commands it runs alone (checked: a running command kept going through it).

## 0.1.4 (2026-12-12)

### Added
- `/btw <question>` asks Codex without interrupting it (also with send now during a turn), answered from the live conversation with Codex's `thread/sample` and never added to it.
- Running now lists the commands Codex keeps running in the background, with time since their last output and a Stop button for each.
- A turn with no Codex event for 10 minutes gets a notice saying what still runs and how to get Codex back. Nothing is stopped. A sleep Codex announces (GPT-6.3 Astra's Persistent mode) doesn't count as silence.
- A background command that finishes while the chat is idle wakes the chat, and Codex gets a short note with its exit code and the end of its output. Commands ending close together share one wake.
- Commands run by Codex's own subagents show in Running now, labelled with the subagent, can be stopped, and keep their app-server.
- When the plugin has to stop Codex (profile removed, Codex folder or program changed, reload, Codex hung or exited), the chat's next reply names the commands that were stopped. The remove-profile dialog lists them before you confirm.

### Fixed
- Commands Codex left running in the background (dev servers, long tests) were killed 10 minutes after the turn, when the idle Codex app-server was stopped. The app-server now stays while any runs.
- A command still running in the background held a send-now message's placement for 30 seconds and a Code Mode step for minutes, then showed as never reported. It now shows as still running in the background as soon as Codex moves on.
- Chat titles: a chat started on Codex was named after OpenCode's title request ("Here is the first message of the conversation:"). It is now named after your first message. Regenerating picks your latest request from the conversation, or another line of the first message, so the title changes.
- A `/btw` sent together with other queued messages wasn't answered. Every one is now answered, and only the other messages go to Codex.
- A `/btw` while Codex was idle could say a command still running had finished. Codex now gets the list of running commands with the question.
- Side questions and compaction now also keep you as the approvals reviewer (Codex 0.177 defaults some sessions to automatic review).

## 0.1.3 (2026-12-11)

### Added
- Codex compacts its thread where OpenCode compacted: once OpenCode applies its checkpoint, the next turn first has Codex compact, once per checkpoint. "Compacting context…" shows while it runs, and Stop interrupts it.
- Each thread's own Codex compaction limit is set 2% of the window above OpenCode's compaction trigger (matching OpenCode 2.4.5's exact rule), as a backstop for growth during a long turn.

### Changed
- A message sent while Codex is working now shows in the chat where Codex read it, with Codex's answer after it. Before, it showed only after the whole reply, followed by an empty extra reply.

### Fixed
- A compaction could hold a chat forever. It now stops at its deadline. If Codex can't confirm the stop, only that Codex thread is held back, and Reset moves the chat to a new one.
- The context meter showed wrong sizes during tool steps and compactions. Each step now reports the real context size, and usage taken while compacting is ignored.
- OpenCode tool results are kept across a compaction, whichever model makes the summary. A result that is lost anyway is reported to Codex with a warning that the tool may already have run.
- A Codex tool that never reports its end no longer keeps a step open, and a step's wait now ends before its OpenCode tool calls time out, even after a long approval.
- Several edge cases where a message sent during a turn was dropped, sent twice, or left the run unfinished.

## 0.1.2 (2026-12-06)

### Changed
- Codex's message phase now reaches OpenCode Desktop. Each message reports whether it is commentary or the final answer so the timeline uses that instead of guessing from position.

### Fixed
- A chat whose Codex thread started without OpenCode tools now prompts for a Reset. Previously the popover read "on" for such a thread, giving no hint that Codex lacked the OpenCode subagent tool.
- Removing a profile now retries deleting its folders briefly, since Windows can hold a file lock right after the profile's Codex process exits.

## 0.1.1 (2026-12-05)

### Fixed
- Delegating to other assistants now goes through OpenCode. When asked to hand work to an assistant or account by name (e.g. "claude1", "Antigravity"), Codex could run that assistant's CLI directly instead, bypassing OpenCode's agent list, sandbox prompts, and permissions. The OpenCode subagent tool now tells Codex that such names are OpenCode providers, how to look up the exact model, and not to delegate through their CLIs. Applies to new chats and after Reset.

## 0.1.0 (2026-12-05)

### Added
- Codex accounts as OpenCode providers: one provider per profile, each backed by its own `codex app-server` process and `CODEX_HOME`. The default `~/.codex` is the first profile and is protected; extra profiles live in `~/.codex1`, `~/.codex2`, and `~/.codex-<name>`. Plugin data is stored outside every Codex home.
- Sign-in from OpenCode through Codex's own flow (browser, device code, or API key). Progress is pushed to the GUI when Codex reports `account/login/completed`.
- One persistent Codex thread per chat: only the new message is sent each turn, and a chat that started on another model hands its history over once. Threads appear in the Codex desktop app's history, named after the chat.
- Modes: Ask (`workspace-write` + `untrusted`: every edit and every command not allowed by your Codex rules asks first, whatever the model decides), Auto (`workspace-write`, Codex's default), Full access (no sandbox, no prompts), and Plan (Codex's Plan collaboration mode).
- Approvals as OpenCode prompts under `codex.execute`, `codex.stdin`, `codex.network`, `codex.edit`, `codex.permissions`, `codex.mcp`, `codex.question`, and `codex.tool` (relayed OpenCode tools that can change things, in Ask and Plan), with a default `codex.*` ask rule.
- OpenCode tools as Codex dynamic tools (subagents, questions, Code Mode, skills, MCP), fixed per thread; changes apply after Reset.
- Lean Codex subagent output: each subagent task gets one start line (name, plus task and model when Codex reports them) and one finish line (status, duration, tool count, final message) in the chat; agent management calls (`spawnAgent`, `wait`, `sendInput`, ...) add none. Status and result come from the subagent's own thread with the parent's signals as fallback, buffering early events if they arrive before the parent names it. Live progress stays unsaved in the pill (`2 agents · Auto`) and the popover's Running now list (folded by default, showing elapsed time, tool count, and latest action). An agent still running when the turn ends gets one line saying so.
- Scoped subagent requests: an approval or OpenCode tool request from a Codex subagent proceeds only if the chat spawned that subagent (as reported by Codex) and Codex ties its current turn to one of the chat's own turns; otherwise it is cancelled. Being named in `wait` or `sendInput` does not count. This holds across the chat's messages so reused subagents work normally. A request arriving before Codex names its subagent waits up to 10 seconds instead of cancelling immediately.
- Steering: a message sent while Codex is working joins the running turn.
- Fast switch (priority tier, off by default) and reasoning efforts as model variants, including `ultra`.
- Rate limits: pill circle and popover bars for the 5-hour and weekly windows, credits, and free limit resets (shown, never used automatically).
- Attachments: images sent directly; other files passed by path (staged under `%LOCALAPPDATA%` on Windows).
- GUI: composer pill and popover, plus Manage Codex Profiles window with Settings (defaults for new chats, "Remember my last choice").
- Slash commands: `/codex-add-profile [name]`, `/codex-profiles`, `/codex-reset`, `/codex-usage`, `/codex-compact`.
- CLI `codex-multiuser`: `list`, `add`, `login`, `status [--usage]`, `logout`, `remove`, `shim`.

### Fixed
- Windows: sandboxed commands failed with the Microsoft Store PowerShell (`CreateProcessAsUserW failed: 5`). Because Codex picks its shell from `PATH` with no setting to override it, when it would pick the Store `pwsh` the plugin adjusts only its app-server's `PATH`: a regular PowerShell 7 goes first if installed, otherwise the Store PowerShell folders are omitted so Codex uses Windows PowerShell 5.1. A regular PowerShell 7 (`winget install --id Microsoft.PowerShell --source winget`) is recommended.
