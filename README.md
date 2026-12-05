# codex-opencode-multiuser

Native OpenCode 2.4+ plugin and cross-platform CLI for using several Codex (ChatGPT) accounts side by side in OpenCode Desktop and the OpenCode CLI. Each account is its own provider, backed by its own `codex app-server` process and its own `CODEX_HOME`. You get Codex's own agent, sandbox and tools, with approvals shown as OpenCode prompts, one persistent Codex thread per chat, in-app sign-in, and a composer pill with live rate limits.

> Your default `~/.codex` is the first profile and is protected: the plugin never writes, moves or deletes anything there and it can't be removed. Extra accounts live in their own folders (`~/.codex1`, `~/.codex-work`, ...). Plugin data is stored outside every Codex home.

---

## Requirements

1. OpenCode 2.4+ (`@opencode/plugin` 2.4.1+).
2. The official Codex CLI (`codex`) installed and on `PATH`, with your default account signed in (`codex login`). Extra accounts sign in from the plugin.
3. Node.js >= 20 for the `codex-multiuser` CLI helper.
4. Windows, recommended: a regular PowerShell 7 install (`winget install --id Microsoft.PowerShell --source winget`). The Microsoft Store PowerShell can't run inside Codex's Windows sandbox, so without a regular install commands use Windows PowerShell 5.1 (see [Windows sandbox](#windows-sandbox)).

## Install

```bash
opencode plugin add codex-opencode-multiuser
opencode service restart
```

The npm package is `codex-opencode-multiuser`. The CLI helper also runs standalone: `npx -p codex-opencode-multiuser codex-multiuser --help`.

From a local checkout, add it to `~/.config/opencode/opencode.jsonc` (on Windows use `file:///C:/path/to/codex_OCP_multiuser`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["file:///path/to/codex_OCP_multiuser"]
}
```

`npm install && npm run build` builds `dist/gui-experimental.cjs` (the GUI, tracked in git so OpenCode loads it without a build) and `dist/cli.mjs` (the CLI).

If `codex` isn't on `PATH`, set `codexPath` in the plugin options or in the registry file.

---

## Profiles

| Profile | Folder | Notes |
|---|---|---|
| `codex-default` | `~/.codex` (or `CODEX_HOME` if set) | Listed first. Shared with the Codex desktop app and CLI. Can't be removed; signing out asks for confirmation because it signs those out too. |
| `codex1`, `codex2`, ... | `~/.codex1`, `~/.codex2` | Added without a name. |
| `codex-<name>` | `~/.codex-<name>` | Added with a name, e.g. "Work" gives `codex-work` in `~/.codex-work`. |

- Add a profile with `/codex-add-profile [name]`, the popover's **Add profile**, or `codex-multiuser add`. Then sign in by **browser**, **device code** (for remote machines) or **API key**. The plugin uses Codex's own sign-in and never reads `auth.json` or tokens.
- New profiles start empty: MCP servers, skills and `AGENTS.md` aren't copied from your default home.
- The profile list lives in `codex-multiuser.json` in OpenCode's config folder (`OPENCODE_CONFIG_DIR`, else `~/.config/opencode`). Per-chat thread maps live next to it in `codex-multiuser/<profile>/`. Edits to the registry are picked up live.
- Profiles can also be declared in the plugin options (`profiles: [{ id, name, codexHome }]`).

## Modes

Pick a mode per chat in the popover. New chats use the default from Settings (Auto unless you change it).

| Mode | Codex sandbox | Codex approvals | What it means |
|---|---|---|---|
| **Ask** | `workspace-write` | `untrusted` | Every edit and every command your Codex rules don't allow asks first, whatever the model decides. Codex has no built-in list of safe commands, so read commands like `ls` ask too, until you allow them with **Always**. An approved command runs in the sandbox, which can write the project. |
| **Auto** (default) | `workspace-write` | `on-request` | Codex's own default. Edits and commands inside the project run in the sandbox without asking; writing outside it, network access or leaving the sandbox asks first. |
| **Full access** | `danger-full-access` | `never` | No sandbox and no prompts. Codex can change anything your user can. Use with care. |
| **Plan** | `read-only` | `on-request` | Codex's Plan collaboration mode: it reads, asks questions and writes a plan, then asks before carrying it out. OpenCode's `plan` agent uses Plan unless you picked a mode in that chat. |

### Windows sandbox

On Windows, Codex enforces these modes with its own Windows sandbox, which has to be set up once per profile. The popover checks it (`windowsSandbox/readiness`) and says when a profile's sandbox is not set up or needs an update.

Until it's ready, the plugin fails closed, because Codex can't enforce `read-only` or `workspace-write` without it:

- **Auto** falls back to **Ask**.
- **Ask** uses the `read-only` sandbox (still with `untrusted`).
- **Plan** uses approval policy `untrusted` instead of `on-request`, so every command your Codex rules don't allow asks first.
- **Full access** is unchanged: it uses no sandbox.

To set it up, click **Set up** next to the sandbox notice in the popover. It runs Codex's own setup for that profile (`windowsSandbox/setupStart`, through the plugin's `setupSandbox` call) and waits for Codex to report the result (`windowsSandbox/setupCompleted`, up to 5 minutes). The `elevated` setup is the stronger one and Windows asks for administrator approval once; `unelevated` needs no admin rights but isolates less. When setup succeeds, the popover checks again and the next turn gets the normal policies.

**Which PowerShell runs commands.** Codex runs every command through PowerShell, and it picks the first `pwsh` on the app-server's `PATH` (then `C:\Program Files\PowerShell\7\pwsh.exe`, then `powershell`). It has no setting for this on Windows. The Microsoft Store PowerShell is an app alias under `WindowsApps` that the sandbox's restricted token can't start, so every sandboxed command would fail with `CreateProcessAsUserW failed: 5 (Access is denied.)`. When Codex would pick it, the plugin changes only the `PATH` of its own `codex app-server` processes:

- If a regular PowerShell 7 is installed (on `PATH` or in `Program Files`), its folder goes first.
- Otherwise the Store PowerShell folders are left out, so Codex uses Windows PowerShell 5.1 from System32. The other app aliases in `%LOCALAPPDATA%\Microsoft\WindowsApps` (`winget`, `python` stubs and so on) are then not on `PATH` for Codex's commands. They can't start inside the sandbox anyway, but in Full access they can't be called by name either.

Nothing changes when Codex would already pick a regular PowerShell, including one you put first on `PATH`, or on other platforms. Your Codex config and other processes are never touched. The pick is made when a profile's app-server starts and applies to every mode, so switching modes never switches shells. The shell name in Codex's context stays `powershell`. If you install PowerShell 7 later, the next app-server uses it, and an existing thread may get a short context update with the new version.

## Approvals and the `codex.*` permission actions

Every approval Codex asks for becomes an OpenCode permission prompt under one of these actions:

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

The plugin adds a default rule `{ action: "codex.*", resource: "*", effect: "ask" }` to each agent right after a catch-all allow, unless you already have a `codex.*` rule. Your own `permission` rules for these actions win, and OpenCode's **Always** is remembered by OpenCode for the exact command or path; nothing is stored inside Codex.

- **Allow** runs the action. **Reject with feedback** declines it; Codex continues, and your feedback is sent to it. A plain **Reject** declines and stops the turn.
- Ask and Plan stop at prompts, so unattended runs (subagents, automations) on these profiles wait until someone answers.

## OpenCode tools

When on (the default), Codex also gets OpenCode's own tools as Codex dynamic tools over the same stdio connection, with no extra port: OpenCode subagents on any model (`task`), OpenCode's question form, Code Mode's `execute`, skills, and your OpenCode MCP servers. Tools Codex already has (files, shell, search, web, todos) aren't passed.

- The set is **fixed per Codex thread**: it's chosen when the chat's thread starts, which keeps the prompt cache stable. Changing the switch mid-chat **applies after Reset**, and the popover says so.
- In Ask and Plan, relayed tools that can change things ask first under `codex.tool`.
- Turn it off for a chat, or for new chats in Settings, to send Codex nothing but its own tools.

## Fast and reasoning effort

- **Fast** (popover switch, off by default) uses Codex's priority tier: about twice as fast, and it uses your limits faster.
- **Effort** is the model variant in OpenCode's model picker: the efforts each model supports (`low` ... `max`), plus **`ultra`** where offered: maximum reasoning with automatic delegation to Codex subagents, which uses noticeably more of your limits.

## Rate limits

Codex pushes the account's limits after every request, so the pill's circle fills with the higher of the 5-hour and weekly windows (yellow from 75 %, red from 90 %, with the percent in the pill). The popover shows both bars with reset times, credits, and the number of **free limit resets** on the account. The plugin shows the resets but never uses one: redeem it in Codex if you want to. **Refresh** reads the limits on demand (also `/codex-usage`). Limits are account-wide, so they include desktop and CLI usage.

## Attachments

- **Images** go to Codex directly (saved and sent as local images).
- **Other files** (PDFs, archives, ...) are saved and passed by path, like an `@`-mention in the Codex CLI; Codex reads them with its own tools. Small text files are inlined.
- Files are saved in the plugin's own folder, never in a Codex home: on Windows under `%LOCALAPPDATA%\opencode\codex-multiuser\<profile>`, which Codex's Windows sandbox can read; elsewhere in the plugin data folder. They're removed when the chat is deleted.

## Turns, steering and handoff

- **One Codex thread per chat**, persistent across restarts. Each turn sends only your new message; Codex keeps the history and caches it.
- **Steering:** a message you send while Codex is working joins the running turn (Codex's native steer) instead of starting over.
- **Handoff:** when a chat that started on another model switches to a Codex profile, the first Codex turn gets a summary of the earlier conversation (up to about 16k characters). OpenCode's own system prompt isn't sent; Codex brings its own instructions and reads `AGENTS.md` itself.
- **Compaction:** Codex compacts on its own limit; `/codex-compact` asks it to compact now. OpenCode's compaction is answered locally, without a model call.
- **Interrupt** stops the Codex turn and withdraws its open prompts.

## Coexistence with the Codex desktop app and CLI

- The plugin runs its own `codex app-server` per profile. It never connects to, starts or restarts the desktop app's daemon.
- Plugin threads appear in the desktop app's history and in `codex resume`, named after the OpenCode chat. If you continue one there, the next OpenCode turn notes "Continued in Codex since your last message" (Codex has that context; OpenCode's transcript doesn't show it).
- Deleting an OpenCode chat forgets its thread mapping; the Codex thread stays.
- Your default profile uses your full Codex config (MCP servers, plugins, memories), exactly like your Codex CLI does; the plugin doesn't override it.

## Slash commands

| Command | What it does |
|---|---|
| `/codex-add-profile [name]` | Add a profile and sign in. |
| `/codex-profiles` | Manage Codex Profiles: use, sign in/out, reveal folder, remove, and Settings (defaults for new chats). |
| `/codex-reset` | Start a new Codex thread for this chat (applies an OpenCode tools change). |
| `/codex-usage` | Show the current rate limits. |
| `/codex-compact` | Ask Codex to compact this chat's thread. |

**Settings** (in Manage): defaults for new chats: OpenCode tools (on), mode (Auto), Fast (off), and "Remember my last choice" (off), which makes your latest pick in a chat the default for the next one. A chat keeps the settings it started with.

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

`login`, `status` and `logout` default to `codex-default`; logging out of it needs `--yes`. Example `status --usage` output:

```
Signed in (chatgpt)
Plan: plus
5 h: 12% used, resets in 2 h 30 min
Weekly: 40% used
```

## Security

- Credentials stay in Codex: the plugin reads account details only through Codex's `account/read`, never `auth.json`; API keys are passed through once and never stored or logged. The opt-in debug log redacts keys, tokens and secrets.
- Each profile's process gets a clean environment: inherited `CODEX_HOME`, OpenAI/Codex API keys and base URLs, and `AZURE_OPENAI_*` are removed before `CODEX_HOME` is set. The plugin checks that the server really uses the profile's folder.
- A method allowlist means the plugin can't call config-writing, plugin, marketplace or delete RPCs on Codex.
- Every approval is answered by you (`approvalsReviewer: user`); requests for unknown threads or items are refused.
- No listening ports.

## Cost notes

- Each chat keeps one thread with a stable prompt prefix: model, effort, sandbox and the OpenCode tool set are fixed at thread start, and only your new message is sent each turn.
- What can invalidate or add to the cache: switching model, toggling Plan, changing mode (Codex adds a short permissions note), or a Reset.
- No hidden calls: no warm-up turns, no title or compaction model calls, no automatic free-reset use. Titles come from OpenCode; compaction is local unless you run `/codex-compact`.
- Fast and `ultra` use your limits faster.
- Your default profile's baseline includes your own Codex config (MCP servers, plugins), the same as in the Codex CLI.

## Known limits

- Uses Codex app-server APIs that are still experimental (dynamic tools, collaboration modes, user-input requests); a Codex CLI update can change them.
- The OpenCode tool set can't change mid-thread: toggling needs a Reset.
- A thread that is open in the Codex desktop app or CLI at the same time can't be continued in OpenCode until it's closed there (Codex allows one writer per thread); Reset starts a new one.
- No live sync with the desktop app: turns made there show up only as Codex's context, not in the OpenCode transcript.
- The context window is learned from the first turn on each model.
- Codex's own subagents (with `ultra`) show as progress lines, not as OpenCode child sessions.

## Development

```bash
npm install
npm run typecheck
npm test          # bun test, against a fake app-server; no real account needed
npm run build
```

Set `CODEX_MULTIUSER_DEBUG_STREAM=1` to log each turn's raw stream (redacted) for diagnosis.

## License

MIT, see [LICENSE](LICENSE).
