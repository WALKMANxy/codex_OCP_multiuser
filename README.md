# codex-opencode-multiuser

An OpenCode 2.4+ plugin and cross-platform CLI for running multiple Codex (ChatGPT) accounts side by side in OpenCode Desktop and the OpenCode CLI. Each account is exposed as its own OpenCode provider, backed by its own `codex app-server` process.

It lets you use several Codex accounts in OpenCode without signing in and out or juggling separate apps, while keeping your default `~/.codex` profile shared with the Codex desktop app and CLI. Each extra account stays isolated in its own `CODEX_HOME`, so Codex handles in-app sign-in, its own agent, sandboxing, tools, persistent thread resumption, prompt caching, and compaction directly. At the same time, Codex's approvals appear as OpenCode permission prompts, Codex can use OpenCode's tools such as subagents and MCP servers, and live account rate limits stay visible in the composer pill and popover.

> Your default `~/.codex` is the first profile and is protected: the plugin never writes, moves, or deletes anything there and it cannot be removed. Extra accounts live in their own folders (`~/.codex1`, `~/.codex-work`, ...). Plugin data is stored outside every Codex home.

## Requirements

- OpenCode 2.4+ (`@opencode/plugin` 2.4.1+)
- Official Codex CLI (`codex`) installed and on `PATH`, with your default account signed in (`codex login`); extra accounts sign in from the plugin
- Node.js >= 20 (for the `codex-multiuser` CLI helper)
- Windows (recommended): a regular PowerShell 7 install (`winget install --id Microsoft.PowerShell --source winget`). The Microsoft Store PowerShell cannot run inside Codex's Windows sandbox, so without a regular install commands fall back to Windows PowerShell 5.1 (see [Windows sandbox](#windows-sandbox)).

## Installation

### From npm

```bash
opencode plugin add codex-opencode-multiuser
opencode service restart
```

The npm package is `codex-opencode-multiuser`. You can also run the CLI helper standalone with `npx -p codex-opencode-multiuser codex-multiuser --help`.

### From a local checkout

Add the checkout to `~/.config/opencode/opencode.jsonc` (on Windows, use `file:///C:/path/to/codex_OCP_multiuser`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["file:///path/to/codex_OCP_multiuser"]
}
```

Run `npm install && npm run build` to build `dist/gui-experimental.cjs` (the GUI for OpenCode 2.5 and older, tracked in git so OpenCode loads it without a build) and `dist/cli.mjs` (the CLI). The GUI for OpenCode 2.6 and newer is `gui/` (a Psychoscript plugin, `gui/plugin.toml` + `gui/init.ts`) and needs no build.

`./gui-experimental` points at `gui/plugin.toml`. On OpenCode 2.5 and older the plugin points it at the bundle and restarts OpenCode's background service once (only within a minute of the service starting, once per plugin version; off with `"guiAutoRestart": false`, after which `opencode service restart` applies it). A checkout used as a `file://` plugin shows `package.json` as changed while it runs on 2.5 or older. Turn the switch off with `"guiAutoSwitch": false`.

If `codex` is not on `PATH`, set `codexPath` in the plugin options or in the registry file.

## Profiles

| Profile | Folder | Notes |
|---|---|---|
| `codex-default` | `~/.codex` (or `CODEX_HOME` if set) | Listed first. Shared with the Codex desktop app and CLI. Cannot be removed; signing out asks for confirmation because it signs those out too. |
| `codex1`, `codex2`, ... | `~/.codex1`, `~/.codex2` | Added without a name. |
| `codex-<name>` | `~/.codex-<name>` | Added with a name, e.g. "Work" gives `codex-work` in `~/.codex-work`. |

Add a profile with `/codex-add-profile [name]`, the popover's Add profile button, or `codex-multiuser add`, then sign in by browser, device code (for remote machines), or API key. The plugin uses Codex's own sign-in and never reads `auth.json` or tokens. New profiles start empty: MCP servers, skills, and `AGENTS.md` are not copied from your default home.

The profile list lives in `codex-multiuser.json` in OpenCode's config folder (`OPENCODE_CONFIG_DIR`, else `~/.config/opencode`), and per-chat thread maps live next to it in `codex-multiuser/<profile>/`. Edits to the registry are picked up live. Profiles can also be declared in the plugin options (`profiles: [{ id, name, codexHome }]`).

## Modes

Pick a mode per chat in the popover. New chats use the default from Settings (`Auto` unless you change it).

| Mode | Codex sandbox | Codex approvals | What it means |
|---|---|---|---|
| Ask | `workspace-write` | `untrusted` | Every edit and every command your Codex rules don't allow asks first, whatever the model decides. Codex has no built-in list of safe commands, so read commands like `ls` ask too, until you allow them with Always. An approved command runs in the sandbox, which can write the project. |
| Auto (default) | `workspace-write` | `on-request` | Codex's own default. Edits and commands inside the project run in the sandbox without asking; writing outside it, network access, or leaving the sandbox asks first. |
| Full access | `danger-full-access` | `never` | No sandbox and no prompts. Codex can change anything your user can. Use with care. |
| Plan | `read-only` | `on-request` | Codex's Plan collaboration mode: it reads, asks questions, and writes a plan, then asks before carrying it out. OpenCode's `plan` agent uses Plan unless you picked a mode in that chat. |

### Windows sandbox

On Windows, Codex enforces these modes with its own Windows sandbox, which must be set up once per profile. The popover checks it (`windowsSandbox/readiness`) and notes when a profile's sandbox is not set up or needs an update.

Until it is ready, the plugin fails closed because Codex cannot enforce `read-only` or `workspace-write` without it:

- Auto falls back to Ask.
- Ask uses the `read-only` sandbox (still with `untrusted`).
- Plan uses approval policy `untrusted` instead of `on-request`, so every command your Codex rules do not allow asks first.
- Full access is unchanged (it uses no sandbox).

To set it up, click Set up next to the sandbox notice in the popover. This runs Codex's own setup for that profile (`windowsSandbox/setupStart`, through the plugin's `setupSandbox` call) and waits for Codex to report the result (`windowsSandbox/setupCompleted`, up to 5 minutes). The `elevated` setup is stronger and prompts Windows for administrator approval once; `unelevated` needs no admin rights but isolates less. Once setup succeeds, the popover checks again and the next turn gets the normal policies.

#### PowerShell selection on Windows

Codex runs every command through PowerShell and picks the first `pwsh` on the app-server's `PATH` (then `C:\Program Files\PowerShell\7\pwsh.exe`, then `powershell`), with no setting to override it on Windows. The Microsoft Store PowerShell is an app alias under `WindowsApps` that the sandbox's restricted token cannot start, causing every sandboxed command to fail with `CreateProcessAsUserW failed: 5 (Access is denied.)`. When Codex would pick it, the plugin adjusts only the `PATH` of its own `codex app-server` processes:

- If a regular PowerShell 7 is installed (on `PATH` or in `Program Files`), its folder goes first.
- Otherwise the Store PowerShell folders are left out so Codex uses Windows PowerShell 5.1 from System32. Other app aliases in `%LOCALAPPDATA%\Microsoft\WindowsApps` (`winget`, `python` stubs, and so on) are then not on `PATH` for Codex's commands. They cannot start inside the sandbox anyway, but in Full access they cannot be called by name either.

Nothing changes when Codex would already pick a regular PowerShell (including one you put first on `PATH`) or on other platforms, and your Codex config and other processes are never touched. The shell is chosen when a profile's app-server starts and applies to every mode, so switching modes never switches shells. The shell name in Codex's context stays `powershell`. If you install PowerShell 7 later, the next app-server uses it, and an existing thread may get a short context update with the new version.

## Approvals and the `codex.*` permission actions

Every approval Codex requests becomes an OpenCode permission prompt under one of these actions:

| Action | When |
|---|---|
| `codex.execute` | A shell command (resource: the command). |
| `codex.stdin` | Writing to a running command's input. |
| `codex.network` | Network access for a command (resource: the host). |
| `codex.edit` | File changes (resources: the paths; the prompt shows the diff). |
| `codex.permissions` | Codex asking for extra file or network permissions for the turn. |
| `codex.mcp` | An MCP tool call that needs approval (resource: the server). |
| `codex.question` | A question from Codex. |
| `codex.tool` | An OpenCode tool relayed in Ask or Plan that can change things (see below). |

The plugin adds a default rule `{ action: "codex.*", resource: "*", effect: "ask" }` to each agent right after a catch-all allow, unless you already have a `codex.*` rule. Your own `permission` rules for these actions win, and OpenCode's Always option is remembered by OpenCode for the exact command or path; nothing is stored inside Codex.

Allow runs the action. Reject with feedback declines it and sends your feedback to Codex so it can continue, while a plain Reject declines and stops the turn. Because Ask and Plan stop at prompts, unattended runs (subagents, automations) on these profiles wait until someone answers.

## OpenCode tools

When enabled (the default), Codex also gets OpenCode's own tools as Codex dynamic tools over the same stdio connection, with no extra port: OpenCode subagents on any model (`task`), OpenCode's question form, Code Mode's `execute`, skills, and your OpenCode MCP servers. Tools Codex already provides (files, shell, search, web, todos) are not passed.

The tool set is fixed per Codex thread at thread start to keep the prompt cache stable. Toggling the switch mid-chat applies after Reset, and the popover says so. In Ask and Plan, relayed tools that can change things ask first under `codex.tool`. Turn it off for a chat, or for new chats in Settings, to send Codex only its own tools.

## Other Sessions

Every model in OpenCode gets these session tools (shared by the Claude, Codex and Antigravity plugins and registered once). They are regular tools, so they work with OpenCode tools off too:

- `session_spawn` starts a session in the same project. By default it is a child of the chat that started it: it shows under that chat, and its reply comes back to it. Ask for a separate session to get a top-level one in your session list instead; it answers you, not the chat that started it.
- `session_send` sends a message to another session, in this project or any other, named by ID or title, saying which session it comes from. The chat's parent, its children, their siblings, sessions it started and sessions that wrote to it need no approval; any other session asks you first. After 20 messages from other sessions without one from you, a chat stops sending until you write.
- `session_list` lists the project's sessions, or every project's, and can search their titles.
- `subagents` lists the subagent sessions the chat started, with each one's state.

A title is looked up in the same project first (outside git, the same folder), then in all of them. A fork gets none of the original's links. OpenCode's own session create and move calls are refused: new sessions go through `session_spawn`.

In Codex chats, Codex is told its OpenCode session and that its own `spawn_agent` and `send_input` are Codex subagents, not OpenCode sessions. With OpenCode's `execute` tool, it is also told to use OpenCode's automations for reminders and recurring work, instead of its own cloud automations. (Both are developer instructions that follow the ones configured in Codex.)

## Fast and reasoning effort

The Fast switch in the popover (off by default) uses Codex's priority tier: about twice as fast, while using your limits faster.

Reasoning effort is selected as the model variant in OpenCode's model picker: the efforts each model supports (`low` ... `max`), plus `ultra` where offered. `ultra` uses maximum reasoning with automatic delegation to Codex subagents and consumes noticeably more of your limits.

## Rate limits

Codex pushes the account's limits after every request. The pill's circle fills with the higher of the 5-hour and weekly windows (yellow from 75%, red from 90%, with the percentage shown in the pill). The popover shows both bars with reset times, credits, and the number of free limit resets on the account. The plugin displays free resets but never redeems one automatically; redeem it in Codex if you want to. Refresh reads limits on demand (also `/codex-usage`). Limits are account-wide and include desktop and CLI usage.

## Attachments

Images are saved and sent to Codex directly as local images. Other files (PDFs, archives, ...) are saved and passed by path, like an `@`-mention in the Codex CLI, so Codex can read them with its own tools; small text files are inlined.

Files are saved in the plugin's own folder, never in a Codex home: on Windows under `%LOCALAPPDATA%\opencode\codex-multiuser\<profile>` (which Codex's Windows sandbox can read), and elsewhere in the plugin data folder. They are removed when the chat is deleted.

## Turns, steering, and handoff

Each chat keeps one persistent Codex thread across restarts. Each turn sends only your new message while Codex keeps and caches the history. A message sent while Codex is working joins the running turn (Codex's own steer) instead of starting over. Once Codex takes it, the reply step ends, so your message shows where Codex read it, and Codex's answer continues after it. A message with files, skills or agents joins at that same point, when OpenCode hands it over.

### While Codex works

The chat stays reachable while Codex works:

- **Ask without interrupting**: send `/btw <question>` (also with send now during a turn). Codex answers from the conversation as it is right now (Codex's `thread/sample`), beside the conversation: neither the question nor the answer becomes part of it, and the running turn goes on untouched.
- **Stop** ends the current answer only. Commands Codex started keep running in the background, and your next message starts a new turn at once.
- **Background commands**: Codex's commands that outlive their tool call (dev servers, long tests and builds) show as "still running in the background" in the reply and in **Running now** in the Codex popover, with time since their last output and a **Stop** button for each. Commands run by Codex's own subagents show there too, labelled with the subagent. The plugin keeps their Codex app-server running while any runs (it used to stop it 10 minutes after the turn, ending them). Deleting the chat stops them; Reset leaves them running until they end.
- **When a background command finishes** while the chat is idle, the chat wakes and Codex gets a short note: which command ended, its exit code and the end of its output. It then reports the result or carries on. Commands ending within a few seconds share one wake. No wake for a command you stopped yourself. Each wake is a model turn.
- **Codex's own subagents** can go on after the turn that started them. They stay in **Running now** until they end, their approvals still reach you, and the chat wakes with their results. OpenCode tools need a running turn, so such a subagent can't use them then.
- **Stopped commands are named**: only stopping Codex itself ends its commands (removing the profile, a changed Codex folder or program, reloading the plugin, Codex hanging or exiting). The chat's next reply then says which commands were stopped and why. The remove-profile dialog lists them before you confirm.
- **Silence**: a turn with no Codex event for 10 minutes gets a notice saying what still runs and how to get Codex back. Nothing is stopped for silence. A sleep Codex announces (GPT-6.3 Astra's Persistent mode) doesn't count.

From Codex 0.177.3, a message you send while a command runs reaches Codex at once; the command goes on in the background. On older Codex versions it waits until Codex stops polling the command.

When a chat that started on another model switches to a Codex profile, the first Codex turn receives a summary of the earlier conversation (up to about 16k characters). OpenCode's own system prompt is not sent; Codex brings its own instructions and reads `AGENTS.md` itself.

OpenCode's compaction requests are answered locally without a model call. Once OpenCode applies that checkpoint, the next turn first has Codex compact the thread (shown as "Compacting context…", and Stop interrupts it), once per checkpoint, then sends your message. Codex's own limit for each thread is set 2% of the window above OpenCode's compaction trigger, as a backstop for growth during a long turn; once it compacted there, the next turn doesn't compact again. Until then OpenCode is told a size below its trigger, or it would compact after every step. `/codex-compact` asks Codex to compact now. A turn waiting for OpenCode tool results keeps them when a compaction hides them from the chat; if a result is lost anyway, Codex is told the tool may already have run. Interrupting stops the Codex turn and withdraws its open prompts.

## Coexistence with the Codex desktop app and CLI

The plugin runs its own `codex app-server` per profile and never connects to, starts, or restarts the desktop app's daemon. Plugin threads appear in the desktop app's history and in `codex resume`, named after the OpenCode chat. If you continue a thread there, the next OpenCode turn notes "Continued in Codex since your last message" (Codex has that context, though OpenCode's transcript does not show it).

Deleting an OpenCode chat forgets its thread mapping while leaving the Codex thread intact. Your default profile uses your full Codex config (MCP servers, plugins, memories), matching your Codex CLI; the plugin does not override it.

## Slash commands

| Command | What it does |
|---|---|
| `/codex-add-profile [name]` | Add a profile and sign in. |
| `/codex-profiles` | Manage Codex Profiles: use, sign in/out, reveal folder, remove, and Settings (defaults for new chats). |
| `/codex-reset` | Start a new Codex thread for this chat (applies an OpenCode tools change). |
| `/codex-usage` | Show the current rate limits. |
| `/codex-refresh-models` | Ask Codex for every profile's model list now (also Refresh models in Manage). Otherwise it is asked again after 6 hours. |
| `/codex-compact` | Ask Codex to compact this chat's thread. |

Settings (in Manage) configures defaults for new chats: OpenCode tools (on), mode (Auto), Fast (off), and "Remember my last choice" (off), which makes your latest pick in a chat the default for the next one. Existing chats keep the settings they started with.

## CLI (`codex-multiuser`)

```bash
codex-multiuser list
codex-multiuser add Work                 # codex-work in ~/.codex-work
codex-multiuser login codex-work         # prints the sign-in URL
codex-multiuser login codex-work --device
codex-multiuser login codex-work --api-key-env OPENAI_API_KEY
codex-multiuser status codex-work --usage
codex-multiuser logout codex-work
codex-multiuser remove codex-work --delete-home
codex-multiuser shim codex-work > codex-work.cmd   # runs `codex` with that profile's CODEX_HOME
```

`login`, `status`, and `logout` default to `codex-default`; logging out of it requires `--yes`. Example `status --usage` output:

```
Signed in (chatgpt)
Plan: plus
5 h: 12% used, resets in 2 h 30 min
Weekly: 40% used
```

## Security

- Credentials stay in Codex: the plugin reads account details only through Codex's `account/read`, never `auth.json`; API keys are passed through once and never stored or logged. The opt-in debug log redacts keys, tokens, and secrets.
- Each profile's process gets a clean environment: inherited `CODEX_HOME`, OpenAI/Codex API keys and base URLs, and `AZURE_OPENAI_*` are removed before `CODEX_HOME` is set. The plugin checks that the server actually uses the profile's folder.
- A method allowlist prevents the plugin from calling config-writing, plugin, marketplace, or delete RPCs on Codex.
- Every approval is answered by you (`approvalsReviewer: user`); requests for unknown threads or items are refused.
- No listening ports.

## Cost notes

- Each chat keeps one thread with a stable prompt prefix: model, effort, sandbox, and the OpenCode tool set are fixed at thread start, and only your new message is sent each turn.
- Switching model, toggling Plan, changing mode (Codex adds a short permissions note), or running Reset can invalidate or add to the cache.
- No hidden calls: no warm-up turns, no title model calls, and no automatic free-reset use. Titles come from OpenCode. OpenCode's compaction summary is made locally; Codex compacts its thread only when OpenCode applies that summary, when the thread reaches Codex's own limit, or when you run `/codex-compact`.
- Fast and `ultra` use your limits faster. GPT-6.3 Astra's `persistent` effort can keep one turn working for up to 24 hours and uses far more.
- A background command or Codex subagent that finishes while the chat is idle wakes it: one model turn per wake.
- Your default profile's baseline includes your own Codex config (MCP servers, plugins), the same as in the Codex CLI.

## Known limits

- Uses Codex app-server APIs that are still experimental (dynamic tools, collaboration modes, user-input requests); a Codex CLI update can change them.
- The OpenCode tool set cannot change mid-thread: toggling it requires a Reset.
- A thread that is open in the Codex desktop app or CLI at the same time cannot be continued in OpenCode until it is closed there (Codex allows one writer per thread); Reset starts a new one.
- No live sync with the desktop app: turns made there show up only as Codex's context, not in the OpenCode transcript.
- The context window is learned from the first turn on each model.
- Codex's own subagents (with `ultra`) show as progress lines, not as OpenCode child sessions.

## Development

```bash
npm install
npm run typecheck # src/, and gui/ against the 2.6 GUI SDK (@opencode/plugin-psychoscript/gui-experimental)
npm test          # bun test, against a fake app-server; no real account needed
npm run build
```

Set `CODEX_MULTIUSER_DEBUG_STREAM=1` to log each turn's raw stream (redacted) for diagnosis.

## License

MIT, see [LICENSE](LICENSE).
