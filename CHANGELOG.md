# Changelog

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
