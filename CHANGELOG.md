# Changelog

## 0.1.2 (2026-12-06)

### Changed
- **Codex's message phase reaches OpenCode Desktop.** Each Codex message carries whether it is commentary or the final answer; the timeline uses it instead of guessing from position.

### Fixed
- **A chat whose Codex thread started without OpenCode tools now asks for a Reset.** The popover read "on" for such a thread, so nothing hinted that Codex had no OpenCode subagent tool.
- **Removing a profile retries deleting its folders** for a moment, as Windows can keep a file locked right after the profile's Codex process stops.

## 0.1.1 (2026-12-05)

### Fixed
- **Delegating to other assistants goes through OpenCode.** Asked to hand work to an assistant or account by name (e.g. "claude1", "Antigravity"), Codex could run that assistant's own command-line tool instead: no OpenCode session in the agent list, approval prompts for leaving the sandbox, and the other account used outside OpenCode's permissions. The OpenCode subagent tool now tells Codex that such names are OpenCode providers, how to look up the exact model, and not to delegate through their CLIs. Applies to new chats and after Reset.

## 0.1.0 (2026-12-05)

### Added
- **Codex accounts as OpenCode providers:** one provider per profile, each backed by its own `codex app-server` process and `CODEX_HOME`. The default `~/.codex` is the first profile and is protected; extra profiles live in `~/.codex1`, `~/.codex2`, `~/.codex-<name>`. Plugin data is stored outside every Codex home.
- **Sign-in from OpenCode** through Codex's own flow: browser, device code or API key. Progress is pushed to the GUI when Codex reports `account/login/completed`.
- **One persistent Codex thread per chat:** only the new message is sent each turn; a chat that started on another model hands its history over once. Threads appear in the Codex desktop app's history, named after the chat.
- **Modes:** Ask (`workspace-write` + `untrusted`: every edit and every command not allowed by your Codex rules asks first, whatever the model decides), Auto (`workspace-write`, Codex's default), Full access (no sandbox, no prompts), Plan (Codex's Plan collaboration mode).
- **Approvals as OpenCode prompts** under `codex.execute`, `codex.stdin`, `codex.network`, `codex.edit`, `codex.permissions`, `codex.mcp`, `codex.question` and `codex.tool` (relayed OpenCode tools that can change things, in Ask and Plan), with a default `codex.*` ask rule.
- **OpenCode tools** as Codex dynamic tools (subagents, questions, Code Mode, skills, MCP), fixed per thread; a change applies after Reset.
- **Codex subagents, kept lean:** each subagent task gets one start line (its name, and its task and model when Codex reports them) and one finish line (status, duration, tool count, final message) in the chat; agent management calls (`spawnAgent`, `wait`, `sendInput`, ...) add none. Status and result come from the subagent's own thread, with the parent's signals as a fallback; its first events are kept briefly if they arrive before the parent names it. What a subagent is doing shows live and unsaved: the pill counts running agents (`2 agents · Auto`) and the popover's **Running now** list shows each one's elapsed time, tool count and latest action. An agent still running when the turn ends gets one line saying so. The popover's **Running now** list is folded by default.
- **Subagent requests are answered only for the chat they belong to:** an approval or OpenCode tool request from a Codex subagent goes ahead only if the chat spawned that subagent (as Codex reports the spawn) and Codex ties its current turn to one of the chat's own turns; otherwise it is cancelled. Being named in `wait` or `sendInput` doesn't count. This holds across the chat's messages, so a subagent reused later is still asked about normally. A request that arrives before Codex names its subagent waits up to 10 seconds instead of being cancelled at once.
- **Steering:** a message sent while Codex works joins the running turn.
- **Fast** switch (priority tier, off by default) and reasoning efforts as model variants, including `ultra`.
- **Rate limits:** pill circle and popover bars for the 5-hour and weekly windows, credits, and free limit resets (shown, never used automatically).
- **Attachments:** images sent directly; other files passed by path (on Windows staged under `%LOCALAPPDATA%`).
- **GUI:** composer pill and popover, Manage Codex Profiles window with Settings (defaults for new chats, "Remember my last choice").
- **Slash commands:** `/codex-add-profile [name]`, `/codex-profiles`, `/codex-reset`, `/codex-usage`, `/codex-compact`.
- **CLI** `codex-multiuser`: `list`, `add`, `login`, `status [--usage]`, `logout`, `remove`, `shim`.

### Fixed
- **Windows: sandboxed commands failed with the Microsoft Store PowerShell** (`CreateProcessAsUserW failed: 5`). Codex picks its shell from `PATH` and has no setting for it, so when it would pick the Store `pwsh`, the plugin adjusts only its app-server's `PATH`: a regular PowerShell 7 goes first if one is installed, otherwise the Store PowerShell folders are left out and Codex uses Windows PowerShell 5.1. A regular PowerShell 7 (`winget install --id Microsoft.PowerShell --source winget`) is recommended.
