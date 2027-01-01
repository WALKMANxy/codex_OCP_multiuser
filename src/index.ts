import { randomUUID } from "node:crypto"
import { unwatchFile, watchFile } from "node:fs"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import { Plugin, Provider } from "@opencode/plugin"
import { samePath } from "./app-server-client.js"
import { AuthManager, type LoginState } from "./auth.js"
import { ChatSettings } from "./chat-settings.js"
import { CodexBridge, chatTitle } from "./codex-bridge.js"
import { redactSecrets } from "./debug-stream.js"
import { COMPACTION_MARKER, compactionDigest, checkpointRecent, checkpointSummary, checkpointTail, checkpointWithTail, messageText, storedCheckpointTail, withMessageIdMarker } from "./handoff.js"
import { ModelCatalog, PACKAGE_ID } from "./models.js"
import {
  APPROVAL_MODES, DEFAULT_PROFILE_ID, addProfileToRegistry, deriveProfileHome, removeProfileFromRegistry, resolveChatDefaults,
  resolveEffectiveProfiles, suggestProfileSlug, updateChatDefaults, validateProfileHome, validateProfileSlug, type ApprovalMode,
  type ChatDefaults, type ProfileInfo, type ProfileOption, type ResolveProfilesOptions,
  providerDisplayName,
} from "./registry.js"
import { CodexMultiuserRpc } from "./rpc.js"
import { WindowsSandbox } from "./sandbox.js"
import { SandboxUsersSync } from "./sandbox-sync.js"
import { ServerManager, type ServerManagerOptions } from "./server-manager.js"
import { endedToolMessage, isRelayedTool } from "./tool-relay.js"
import { SUBAGENTS_TOOL_DESCRIPTION, SUBAGENTS_TOOL_INPUT, SUBAGENTS_TOOL_NAME, formatSubagents, listSubagents } from "./subagents-tool.js"
import { blockedSessionTool, insertSessionLinkAsk, sessionLinkTools } from "./session-link.js"
import { UsageTracker } from "./usage.js"
import { ensureGuiExport } from "./gui-compat.js"

type ProfileInput = { profileId: string }
type SessionInput = ProfileInput & { sessionID: string }

export async function setupCodex(ctx: Plugin.Context, serverOptions: Partial<ServerManagerOptions> = {}) {
  const cwd = ctx.location.directory
  const options = ctx.options ?? {}
  // Desktop GUI: point ./gui-experimental at the format this OpenCode loads (Psychoscript plugin.toml
  // from 2.6, the default; legacy .cjs before, applied with one automatic service restart, off with
  // `guiAutoRestart: false`). Off entirely with `guiAutoSwitch: false`, and under tests.
  if (options.guiAutoSwitch !== false && process.env.NODE_ENV !== "test") {
    void ensureGuiExport("codex-opencode-multiuser", { autoRestart: options.guiAutoRestart !== false })
  }
  const configuredCodexPath = typeof options.codexPath === "string" ? options.codexPath.trim() || undefined : undefined
  const paths: ResolveProfilesOptions = {
    homeDir: typeof options.homeDir === "string" ? options.homeDir : undefined,
    registryPath: typeof options.registryPath === "string" ? options.registryPath : undefined,
    env: process.env,
    optionProfiles: Array.isArray(options.profiles) ? options.profiles.filter((profile): profile is ProfileOption =>
      !!profile && typeof profile === "object" && "codexHome" in profile && typeof profile.codexHome === "string" &&
      (!("id" in profile) || typeof profile.id === "string") && (!("name" in profile) || typeof profile.name === "string"),
    ) : undefined,
  }
  let effective = await resolveEffectiveProfiles(paths)
  let profiles = new Map(effective.profiles.map((profile) => [profile.id, profile]))
  let defaults = resolveChatDefaults(effective.registry)
  let stopping = false
  let reconcile = Promise.resolve()
  const servers = new ServerManager({
    cwd, homeDir: paths.homeDir, codexPath: configuredCodexPath ?? effective.registry.codexPath, ...serverOptions,
  })
  const generation = new Map<string, string>()
  const registrations: { dispose(): Promise<void> }[] = []
  const latestUser = new Map<string, string>()
  const terminalLogins = new Map<string, LoginState>()
  const removing = new Set<string>()
  const replacing = new Set<string>()
  const controller = new AbortController()
  const steering = new Map<string, AbortController>()
  const withdrawnApprovals = new Set<string>()
  const settings = new ChatSettings(paths)
  const sandbox = new WindowsSandbox(servers)
  // Every profile's copy of the Windows sandbox accounts' passwords kept the same, so one
  // profile's sandbox setup no longer makes the others ask for it again (see sandbox-sync.ts).
  const sandboxUsers = new SandboxUsersSync()
  sandboxUsers.setHomes(effective.profiles.map((profile) => profile.codexHome))
  let rpcEvents: { emit?: (name: string, data: unknown) => unknown } | undefined
  const emit = (name: "usageChanged" | "profilesChanged" | "loginChanged" | "activityChanged", data: unknown) => {
    if (stopping || typeof rpcEvents?.emit !== "function") return
    try {
      void Promise.resolve(rpcEvents.emit(name, data)).catch(() => {})
    } catch {}
  }
  const usage = new UsageTracker(servers, (summary) => emit("usageChanged", summary))
  const background = (promise: Promise<unknown>) => { void promise.catch(() => {}) }
  const catalog = new ModelCatalog(paths, servers, (id) => {
    generation.set(id, randomUUID())
    if (!stopping) background(ctx.provider.reload())
  })
  const available = (id: string) => removing.has(id) || replacing.has(id) ? undefined : profiles.get(id)
  const profileFor = (id: string) => {
    const profile = available(id)
    if (!profile || stopping) throw new Error(`Unknown Codex profile: ${id}`)
    return profile
  }
  /** Why a profile has no rate limits to show, when Codex gave none and no error. */
  const usageGap = async (profile: ProfileInfo): Promise<string | null> => {
    const signIn = "Not signed in. Sign in to see the rate limits."
    // A profile whose Codex folder doesn't exist yet has never signed in; reading its account
    // would start Codex and create the folder.
    if (!(await stat(profile.codexHome).then((s) => s.isDirectory(), () => false))) return signIn
    const status = await auth.status(profile).catch(() => undefined)
    if (!status) return null
    if (!status.account) return status.requiresOpenaiAuth ? signIn : null
    return status.account.type === "apiKey" ? "Rate limits are shown only for ChatGPT sign-ins, not API keys." : null
  }
  // Rate limits belong to the signed-in account: drop them when it signs out or changes.
  const resetUsage = (profile: ProfileInfo) => {
    if (available(profile.id)?.codexHome !== profile.codexHome || stopping) return
    bridge.clearQuota(profile.id)
    usage.forget(profile.id)
    emit("usageChanged", usage.peek(profile.id))
  }
  const refreshAfterAuth = (profile: ProfileInfo) => {
    if (available(profile.id)?.codexHome !== profile.codexHome || stopping) return
    resetUsage(profile)
    catalog.invalidate(profile)
    background(catalog.refresh(profile))
  }
  const auth = new AuthManager(servers, refreshAfterAuth)
  const bridge = new CodexBridge(servers, {
    usage: (profileId) => usage.peek(profileId),
    paths,
    cwd,
    // Live subagent status for the pill and popover (throttled by the bridge; never stored).
    onActivity: (profileId, sessionID, items) => emit("activityChanged", { profileId, sessionID, items }),
    profileActive: (profile) => !stopping && available(profile.id)?.codexHome === profile.codexHome,
    selection: async (profile, model, effort, sessionID, agent) => {
      if (profileFor(profile.id).codexHome !== profile.codexHome) throw new Error("The Codex profile home changed")
      await catalog.refresh(profile).catch(() => {})
      if (profileFor(profile.id).codexHome !== profile.codexHome) throw new Error("The Codex profile home changed")
      const selected = sessionID ? await settings.get(profile.id, sessionID, defaults, true, agent) : { ...defaults, mode: "ask" as const }
      // Not ready (Windows sandbox not set up): Auto falls back to Ask, which stays read-only, and
      // Plan also approves every untrusted command, since Codex can't enforce read-only then.
      const sandboxReady = selected.mode === "full-access" || await sandbox.readiness(profile).catch(() => "unknown") === "ready"
      const mode = selected.mode === "auto" && !sandboxReady ? "ask" : selected.mode
      return { ...catalog.selection(profile, model, effort, selected.fast), mode, codeMode: selected.codeMode, sandboxReady }
    },
    session: async (sessionID) => {
      const session = await ctx.session.get({ sessionID })
      const base = session.location?.directory ?? cwd
      const parent = (session as { parentID?: unknown }).parentID
      return {
        title: session.title, cwd: isAbsolute(base) ? resolve(base, session.subpath ?? "") : cwd,
        subagent: typeof parent === "string" && parent.length > 0,
      }
    },
    history: ctx.session.context ? (sessionID) => ctx.session.context({ sessionID }) : undefined,
    // Starts a turn in an idle chat (a queued synthetic message), only while it uses this profile:
    // another model would get the wake text as the user's words.
    wakeSession: ctx.session.synthetic ? async (profileId, sessionID, text) => {
      if (stopping || !available(profileId)) return false
      const session = await ctx.session.get({ sessionID })
      if (!available(profileId)) return false
      if (session.model && session.model.providerID !== profileId) return false
      await ctx.session.synthetic({ sessionID, text, delivery: "queue", resume: true })
      return true
    } : undefined,
    modelContext: (profile, model, window) => background(catalog.context(profile, model, window)),
    assertPermission: ctx.permission?.assert ? (input) => ctx.permission.assert(input) : undefined,
    cancelPermission: ctx.permission?.list ? async (sessionID, approvalId) => {
      withdrawnApprovals.add(approvalId)
      if (withdrawnApprovals.size > 1_024) withdrawnApprovals.delete(withdrawnApprovals.values().next().value!)
      const pending = await ctx.permission.list({ sessionID })
      for (const request of pending) {
        if (request.metadata?.codexApprovalId === approvalId) {
          await ctx.permission.reply({ sessionID, requestID: request.id, decision: "reject" })
        }
      }
    } : undefined,
    unauthorized: (profile) => {
      auth.invalidate(profile.id)
      resetUsage(profile)
      background(auth.status(profile).then(() => refreshAfterAuth(profile)))
    },
  })

  const warmCatalog = (profile: ProfileInfo) => background(stat(profile.codexHome).then(async (info) => {
    if (info.isDirectory() && !stopping && available(profile.id)?.codexHome === profile.codexHome) await catalog.refresh(profile)
  }))
  const chatState = async (profileId: string, sessionID: string, agent?: string) => {
    const chosen = await settings.get(profileId, sessionID, defaults, false, agent)
    const activeCodeMode = await bridge.threadCodeMode(profileId, sessionID)
    return { ...chosen, ...(activeCodeMode === undefined ? {} : { activeCodeMode, resetRequired: activeCodeMode !== chosen.codeMode }) }
  }
  const refreshProfiles = () => {
    const pending = reconcile.then(async () => {
      if (stopping) return
      const next = await resolveEffectiveProfiles(paths)
      const previous = profiles
      const nextById = new Map(next.profiles.map((profile) => [profile.id, profile]))
      const nextCodexPath = configuredCodexPath ?? next.registry.codexPath
      const binaryChanged = nextCodexPath !== (configuredCodexPath ?? effective.registry.codexPath)
      const replaced = [...previous.values()].filter((profile) => binaryChanged || nextById.get(profile.id)?.codexHome !== profile.codexHome)
      servers.setCodexPath(nextCodexPath ?? serverOptions.codexPath)
      for (const { id } of replaced) replacing.add(id)
      try {
        await Promise.all(replaced.map(async ({ id }) => {
          const job = auth.loginJob(id)
          job?.cancel()
          bridge.stopProfile(id, "replaced")
          await servers.stop(id)
          await bridge.settleProfile(id)
          await job?.done
          auth.invalidate(id)
          catalog.remove(id)
          usage.forget(id)
          generation.delete(id)
          terminalLogins.delete(id)
        }))
        if (stopping) return
        effective = next
        profiles = nextById
      } finally {
        for (const { id } of replaced) replacing.delete(id)
      }
      defaults = resolveChatDefaults(next.registry)
      sandboxUsers.setHomes(next.profiles.map((profile) => profile.codexHome))
      await Promise.all(next.profiles.map(async (profile) => {
        if (!generation.has(profile.id)) {
          generation.set(profile.id, randomUUID())
          await catalog.load(profile)
          warmCatalog(profile)
        }
      }))
      await ctx.provider.reload()
      emit("profilesChanged", { reason: "updated" })
    })
    reconcile = pending.catch(() => {})
    return pending
  }
  const registryPath = effective.registryPath
  const onRegistryChange = () => background(refreshProfiles())
  const cleanup = async () => {
    stopping = true
    unwatchFile(registryPath, onRegistryChange)
    controller.abort()
    usage.dispose()
    sandboxUsers.dispose()
    for (const pending of steering.values()) pending.abort()
    steering.clear()
    await Promise.allSettled([auth.dispose(), bridge.dispose(), reconcile, ...registrations.map((reg) => reg.dispose())])
  }

  try {
    await Promise.all(effective.profiles.map(async (profile) => {
      generation.set(profile.id, randomUUID())
      await catalog.load(profile)
    }))
    registrations.push(await ctx.provider.transform((editor) => {
      for (const profile of profiles.values()) {
        if (editor.get(profile.id)) editor.remove(profile.id)
        editor.add({
          info: { ...Provider.Info.empty(Provider.ID.make(profile.id)), name: providerDisplayName("Codex", profile.name), activation: "enabled", package: PACKAGE_ID },
          models: catalog.entries(profile, generation.get(profile.id) ?? ""),
        })
      }
    }))
    registrations.push(await ctx.agent.transform((editor) => {
      for (const agent of editor.list()) {
        editor.update(agent.id, (draft) => {
          const rules = draft.permissions
          if (rules.some((rule) => rule.action === "codex.*" && rule.resource === "*")) return
          const fallback = rules.findIndex((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "allow")
          if (fallback >= 0) rules.splice(fallback + 1, 0, { action: "codex.*", resource: "*", effect: "ask" })
        })
        // Messaging a session the chat isn't linked to asks first (session_send).
        editor.update(agent.id, (draft) => insertSessionLinkAsk(draft.permissions as any))
      }
    }))
    // `subagents`: the chat's subagent sessions and their state, for any model. The Claude and
    // Antigravity plugins may register the same tool: the first one registered is kept.
    if (typeof (ctx as any).tool?.transform === "function" && typeof ctx.session?.list === "function") {
      try {
        registrations.push(await (ctx as any).tool.transform((editor: any) => {
          if (editor.get(SUBAGENTS_TOOL_NAME)) return
          editor.add({
            name: SUBAGENTS_TOOL_NAME,
            description: SUBAGENTS_TOOL_DESCRIPTION,
            input: SUBAGENTS_TOOL_INPUT,
            execute: async (input: any, context: any) => {
              const { entries, truncated } = await listSubagents((query) => ctx.session.list(query as any), String(context.sessionID))
              return { content: formatSubagents(entries, Date.now(), Boolean(input?.running_only), truncated) }
            },
          })
        }))
      } catch {}
    }
    // Session linking (session_spawn, session_send, session_list): for any model. The Claude and
    // Antigravity plugins register the same tools: the first one registered is kept.
    if (typeof (ctx as any).tool?.transform === "function" && typeof ctx.session?.create === "function" && typeof ctx.session?.synthetic === "function") {
      try {
        const linkTools = sessionLinkTools({
          get: (sessionID) => ctx.session.get({ sessionID } as any),
          list: (query) => ctx.session.list(query as any),
          create: (input) => ctx.session.create(input as any),
          synthetic: (input) => ctx.session.synthetic(input as any),
          context: (sessionID) => ctx.session.context({ sessionID } as any),
          assert: (input) => (ctx as any).permission.assert(input),
        })
        registrations.push(await (ctx as any).tool.transform((editor: any) => {
          for (const tool of linkTools) {
            if (editor.get(tool.name)) continue
            editor.add({
              name: tool.name,
              description: tool.description,
              input: tool.input,
              options: tool.options,
              execute: (input: any, context: any) => tool.execute(input, context),
            })
          }
        }))
      } catch {}
    }
    // OpenCode's own session create and move, refused when called (also from Code Mode): a new
    // session goes through session_spawn, which links it to the chat.
    if (typeof (ctx as any).tool?.hook === "function") {
      try {
        registrations.push(await (ctx as any).tool.hook("execute.before", (event: any) => {
          const reason = blockedSessionTool(String(event?.tool ?? ""))
          if (reason) throw new Error(reason)
        }))
        registrations.push(await (ctx as any).tool.hook("execute.after", (event: any) => {
          bridge.captureToolResults(String(event?.sessionID), [endedToolMessage(event)])
        }))
      } catch {}
    }
    registrations.push(await ctx.aisdk.hook("sdk", (input) => {
      if (input.package !== PACKAGE_ID && input.model?.package !== PACKAGE_ID) return
      const profile = input.model && available(input.model.providerID)
      if (profile) input.sdk = { languageModel: (id: string) => bridge.model(profile, id) }
    }))
    registrations.push(await ctx.aisdk.hook("language", (input) => {
      if (input.model?.package !== PACKAGE_ID) return
      const profile = available(input.model.providerID)
      if (profile) input.language = bridge.model(profile, input.model.modelID ?? input.model.id)
    }))
    // Each prompt as OpenCode receives it: after a compaction that keeps recent messages verbatim,
    // the new message reaches the plugin only as text, and this is where its ID and text are known.
    registrations.push(await ctx.session.hook("prompt", (input: any) => {
      const prompt = input?.prompt
      if (typeof input?.sessionID !== "string" || typeof input?.messageID !== "string" || typeof prompt?.text !== "string") return
      bridge.rememberPrompt(input.sessionID, {
        id: input.messageID,
        text: prompt.text,
        attachments: Boolean(prompt.files?.length || prompt.agents?.length || prompt.skills?.length),
      })
    }))
    registrations.push(await ctx.session.hook("context", async (input) => {
      if (!available(input.model.providerID)) return
      // After a compaction OpenCode sends only the checkpoint, the new message folded into it as
      // text: put the messages back after it, so Codex gets the message, not the checkpoint.
      const checkpoint = (input.messages as any[]).findLast((message) => message?.role === "user" || message?.role === "assistant")
      const checkpointText = checkpoint?.role === "user" ? messageText(checkpoint) : ""
      const keptSummary = checkpointText ? checkpointSummary(checkpointText) : undefined
      const keptFrom = keptSummary ? checkpoint.metadata?.keepID : undefined
      // OpenCode kept recent messages verbatim from keepID, which the summary request never had:
      // messages recorded without it are stale (an old one already answered there). What is still
      // to be answered: the prompts Codex hasn't covered, checked against the kept stretch's text.
      const recorded = keptSummary ? bridge.checkpointTailFor(input.sessionID, keptSummary) : undefined
      const stale = typeof keptFrom === "string" && !recorded?.some((message: any) => message?.id === keptFrom)
      const kept = stale ? await bridge.keptTailFor(input.model.providerID, input.sessionID, checkpointRecent(checkpoint, checkpointText)) : undefined
      input.messages = checkpointWithTail(input.messages as any[], (summary) => stale ? kept : bridge.checkpointTailFor(input.sessionID, summary)) as any
      // Not kept in memory (a restart since the compaction, or a kept stretch): from OpenCode's stored messages.
      const last = (input.messages as any[]).findLast((message) => message?.role === "user" || message?.role === "assistant")
      const keepId = last?.role === "user" && checkpointSummary(messageText(last)) ? last.metadata?.keepID : undefined
      if (typeof keepId === "string" && ctx.session.context) {
        const stored = await Promise.resolve(ctx.session.context({ sessionID: input.sessionID } as any)).catch(() => undefined)
        const tail = Array.isArray(stored) ? storedCheckpointTail(stored, keepId) : []
        if (tail.length) input.messages = [...input.messages, ...tail] as any
      }
      // OpenCode's stored messages don't reach behind a checkpoint: from its own text, then.
      const newest = (input.messages as any[]).findLast((message) => message?.role === "user" || message?.role === "assistant")
      if (newest?.role === "user" && checkpointSummary(messageText(newest))) {
        input.messages = [...input.messages, ...bridge.foldedTailFor(input.sessionID, checkpointRecent(newest, messageText(newest)))] as any
      }
      // The checkpoint's stored metadata names the thread a summary this plugin made covers; the
      // request rebuilds the checkpoint without it, so the bridge is told here.
      for (const message of input.messages as any[]) {
        const covers = message?.role === "user" ? message.metadata?.[COMPACTION_MARKER] : undefined
        const summary = covers ? checkpointSummary(messageText(message)) : undefined
        if (summary) bridge.noteCheckpointCoverage(input.sessionID, summary, covers)
      }
      const user = input.messages.findLast((message) => message.role === "user")
      if (user?.id) latestUser.set(input.sessionID, user.id)
      else latestUser.delete(input.sessionID)
      // Every user message carries its ID, so a request's newly delivered messages can be told
      // apart from ones Codex already has. In a marker text part: OpenCode 2.6 passes only a
      // message's text and files on to the model.
      input.messages = input.messages.map((message) => message.role === "user" ? withMessageIdMarker(message) : message)
      input.system = []
      input.tools = Object.fromEntries(Object.entries(input.tools ?? {}).filter(([name]) => isRelayedTool(name)))
    }))
    registrations.push(await ctx.session.hook("model.request", (input) => {
      if (!available(input.model.providerID)) return
      input.headers["x-opencode-session-id"] = input.sessionID
      input.headers["x-opencode-request-kind"] = input.kind
      input.headers["x-opencode-agent"] = input.agent
      input.headers["x-opencode-variant"] = input.model.variant ?? ""
      const messageId = latestUser.get(input.sessionID)
      if (messageId && input.kind === "primary") input.headers["x-opencode-user-message-id"] = messageId
    }))
    registrations.push(await ctx.session.hook("title", (input) => {
      if (!available(input.model.providerID) || input.result) return
      const text = input.messages.filter((message) => message.role === "user")
        .flatMap((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n")
      input.result = chatTitle(text)
    }))
    registrations.push(await ctx.session.hook("compaction", async (input) => {
      // First, whatever model compacts and whoever answers: a Codex turn waiting for tool results
      // keeps them, since the next prompt may only have the checkpoint.
      bridge.captureToolResults(input.sessionID, input.messages)
      // OpenCode also calls this ahead of time to prepare a summary: Codex compacts its thread when
      // the checkpoint is applied (see the bridge's compactForCheckpoint), not here.
      if (!available(input.model.providerID) || input.result) return
      const coverage = await bridge.compactionCoverage(input.model.providerID, input.sessionID).catch(() => undefined)
      const summary = compactionDigest(input.messages, { coveredByCodex: !!coverage })
      // OpenCode passes the new message that triggered the compaction too, then folds it into the
      // checkpoint: remembered, so the context hook can put it back (see checkpointWithTail).
      bridge.rememberCheckpointTail(input.sessionID, summary, checkpointTail(input.messages as any[]))
      input.result = {
        summary,
        ...(coverage ? { metadata: { [COMPACTION_MARKER]: coverage } } : {}),
      }
    }))
    const rpcRegistration = await ctx.rpc.register(CodexMultiuserRpc, {
      listProfiles: async () => ({ profiles: effective.profiles }),
      addProfile: async (input) => {
        const { name, id, codexHome } = input as { name?: string; id?: string; codexHome?: string }
        const profile = await addProfileToRegistry({ ...paths, homeDir: paths.homeDir ?? homedir(), name, id, codexHome })
        await refreshProfiles()
        return profile
      },
      removeProfile: async (input) => {
        const { profileId, deleteHome } = input as ProfileInput & { deleteHome?: boolean }
        const profile = profileFor(profileId)
        if (!profile.removable) throw new Error("This Codex profile can't be removed")
        removing.add(profileId)
        try {
          const job = auth.loginJob(profileId)
          job?.cancel()
          const stoppedCommands = bridge.stopProfile(profileId, "removed")
          await servers.stop(profileId)
          await bridge.settleProfile(profileId)
          await job?.done
          await catalog.settle(profile)
          const { deletedHome } = await removeProfileFromRegistry({ ...paths, homeDir: paths.homeDir ?? homedir(), id: profileId, deleteHome })
          await refreshProfiles()
          return { profiles: effective.profiles, deletedHome, ...(stoppedCommands.length ? { stoppedCommands } : {}) }
        } finally {
          removing.delete(profileId)
        }
      },
      accountStatus: async (input) => {
        const { profileId } = input as ProfileInput
        const { account, requiresOpenaiAuth } = await auth.status(profileFor(profileId))
        return {
          type: account?.type ?? null,
          email: account?.type === "chatgpt" && typeof account.email === "string" ? account.email : null,
          plan: account?.type === "chatgpt" && typeof account.planType === "string" ? account.planType : null,
          signInRequired: !account && requiresOpenaiAuth,
        }
      },
      startLogin: async (input) => {
        const { profileId, method, apiKey } = input as ProfileInput & { method: "chatgpt" | "chatgptDeviceCode" | "apiKey"; apiKey?: string }
        const profile = profileFor(profileId)
        if (method === "apiKey" && !apiKey?.trim()) throw new Error("Enter an API key")
        const job = auth.login(profile, method === "apiKey" ? { type: method, apiKey: apiKey! } : { type: method })
        terminalLogins.delete(profileId)
        // Codex reports the end of a browser or device-code sign-in with account/login/completed,
        // which the auth job waits on; the GUI hears about it through loginChanged instead of polling.
        background(job.ready.then((state) => { if (auth.loginJob(profileId) === job) emit("loginChanged", { profileId, ...state }) }))
        background(job.done.then((state) => {
          // A newer sign-in may already have started: its state wins.
          const current = auth.loginJob(profileId)
          if (current && current !== job) return
          terminalLogins.set(profileId, state)
          emit("loginChanged", { profileId, ...state })
        }))
        return method === "apiKey" ? job.done : job.ready
      },
      loginState: async (input) => {
        const { profileId } = input as ProfileInput
        profileFor(profileId)
        return auth.loginJob(profileId)?.state ?? terminalLogins.get(profileId) ?? { phase: "idle" }
      },
      cancelLogin: async (input) => {
        const { profileId } = input as ProfileInput
        profileFor(profileId)
        const job = auth.loginJob(profileId)
        job?.cancel()
        return { ok: !!job }
      },
      logout: async (input) => {
        const { profileId, confirmDefault } = input as ProfileInput & { confirmDefault?: boolean }
        if (profileId === DEFAULT_PROFILE_ID && !confirmDefault) throw new Error("Confirm sign-out from Codex desktop and CLI")
        const profile = profileFor(profileId)
        await auth.logout(profile)
        terminalLogins.delete(profileId)
        resetUsage(profile)
        return { ok: true }
      },
      chatState: async (input) => {
        const { profileId, sessionID } = input as SessionInput
        profileFor(profileId)
        return chatState(profileId, sessionID, (await ctx.session.get({ sessionID })).agent)
      },
      setMode: async (input) => {
        const { profileId, sessionID, mode } = input as SessionInput & { mode: ApprovalMode }
        profileFor(profileId)
        const session = await ctx.session.get({ sessionID })
        await settings.set(profileId, sessionID, { modeOverride: mode })
        defaults = await updateChatDefaults(paths, { mode }, { onlyIfRemember: true })
        return chatState(profileId, sessionID, session.agent)
      },
      setCodeMode: async (input) => {
        const { profileId, sessionID, codeMode } = input as SessionInput & { codeMode: boolean }
        profileFor(profileId)
        const session = await ctx.session.get({ sessionID })
        await settings.set(profileId, sessionID, { codeMode })
        defaults = await updateChatDefaults(paths, { codeMode }, { onlyIfRemember: true })
        return chatState(profileId, sessionID, session.agent)
      },
      sandboxReadiness: async (input) => {
        const { profileId } = input as ProfileInput
        return { status: await sandbox.readiness(profileFor(profileId), true).catch(() => "unknown" as const) }
      },
      setupSandbox: async (input) => {
        const { profileId, mode } = input as ProfileInput & { mode: "elevated" | "unelevated" }
        const ok = await sandbox.setup(profileFor(profileId), mode, cwd)
        // The other profiles get the new passwords now, not at the next change the watcher sees.
        await sandboxUsers.sync()
        return { ok }
      },
      setFast: async (input) => {
        const { profileId, sessionID, fast } = input as SessionInput & { fast: boolean }
        profileFor(profileId)
        await ctx.session.get({ sessionID })
        await settings.set(profileId, sessionID, { fast })
        defaults = await updateChatDefaults(paths, { fast }, { onlyIfRemember: true })
        return { fast }
      },
      resetSession: async (input) => {
        const { profileId, sessionID } = input as SessionInput
        profileFor(profileId)
        await ctx.session.get({ sessionID })
        await bridge.forget(profileId, sessionID)
        return { ok: true }
      },
      compactSession: async (input) => {
        const { profileId, sessionID } = input as SessionInput
        const profile = profileFor(profileId)
        await ctx.session.get({ sessionID })
        await bridge.compact(profile, sessionID)
        return { ok: true }
      },
      refreshModels: async () => ({
        profiles: await Promise.all([...profiles.values()].filter((profile) => available(profile.id)).map(async (profile) => {
          // A profile whose Codex folder doesn't exist yet has never signed in: asking would create it.
          const exists = await stat(profile.codexHome).then((s) => s.isDirectory(), () => false)
          const updated = exists && await catalog.refresh(profile, true).catch(() => false)
          return { profileId: profile.id, name: profile.name, updated, modelCount: catalog.count(profile) }
        })),
      }),
      getUsage: async (input) => {
        const { profileId, force } = input as ProfileInput & { force?: boolean }
        const profile = profileFor(profileId)
        const summary = await usage.get(profile, force === true)
        if (summary.fetchedAt || summary.error) return summary
        return { ...summary, error: await usageGap(profile) }
      },
      getActivity: async (input) => {
        const { profileId, sessionID } = input as ProfileInput & { sessionID: string }
        return { items: bridge.getActivity(profileId, sessionID) }
      },
      stopCommand: async (input) => {
        const { profileId, sessionID, id } = input as SessionInput & { id: string }
        profileFor(profileId)
        return { ok: await bridge.stopCommand(profileId, sessionID, id) }
      },
      runningCommands: async (input) => {
        const { profileId } = input as ProfileInput
        profileFor(profileId)
        return { commands: bridge.runningCommands(profileId) }
      },
      getChatDefaults: async () => defaults,
      setChatDefaults: async (input) => {
        const raw = (input ?? {}) as Record<string, unknown>
        const patch: { -readonly [K in keyof ChatDefaults]?: ChatDefaults[K] } = {}
        for (const key of ["codeMode", "fast", "remember"] as const) {
          if (raw[key] !== undefined) {
            if (typeof raw[key] !== "boolean") throw new Error(`${key} must be true or false`)
            patch[key] = raw[key] as boolean
          }
        }
        if (raw.mode !== undefined) {
          if (!(APPROVAL_MODES as readonly unknown[]).includes(raw.mode)) throw new Error("Unknown mode")
          patch.mode = raw.mode as ApprovalMode
        }
        defaults = await updateChatDefaults(paths, patch)
        return defaults
      },
      suggestProfile: async (input) => {
        const { name, id } = (input ?? {}) as { name?: string; id?: string }
        const homeDir = paths.homeDir ?? homedir()
        const slug = id?.trim() || suggestProfileSlug(name ?? "")
        const valid = validateProfileSlug(slug)
        const codexHome = deriveProfileHome(slug, homeDir)
        if (!valid.ok) return { id: slug, codexHome, error: valid.error }
        if (profiles.has(slug)) return { id: slug, codexHome, error: `Profile "${slug}" already exists` }
        const home = await validateProfileHome(codexHome, { ...paths, homeDir, existing: [...profiles.values()].filter((p) => p.kind !== "default") })
        return { id: slug, codexHome, error: home.ok ? null : home.error }
      },
    })
    rpcEvents = (rpcRegistration as { events?: typeof rpcEvents }).events
    registrations.push(rpcRegistration)
    watchFile(registryPath, { interval: 1_000, persistent: false }, onRegistryChange)
    for (const profile of effective.profiles) warmCatalog(profile)
    background((async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.inbox.enqueued", "session.inbox.cancelled", "session.inbox.delivery.changed",
          "session.execution.interrupted", "session.execution.failed", "session.execution.succeeded", "session.deleted", "permission.asked",
        ],
        signal: controller.signal,
      })) {
        try {
          if (event.location?.directory && !samePath(cwd, event.location.directory)) continue
          const { sessionID } = event.data
          if (event.type === "permission.asked") {
            const approvalId = event.data.metadata?.codexApprovalId
            if (typeof approvalId === "string" && withdrawnApprovals.has(approvalId)) {
              background(ctx.permission.reply({ sessionID, requestID: event.data.id, decision: "reject" }))
            }
          } else if (event.type === "session.inbox.enqueued") {
            const { item } = event.data
            const payload = item.payload as { text?: unknown; files?: unknown[]; skills?: unknown[]; agents?: unknown[] }
            // These never pass the `prompt` hook (see there): remembered from here.
            if (item.type === "synthetic" && typeof payload.text === "string") {
              bridge.rememberPrompt(sessionID, { id: event.data.inboxID, text: payload.text, attachments: Boolean(payload.files?.length) })
            }
            // A subagent's result or another session's message (synthetic) too: Codex gets it
            // mid-turn, as the user's own messages, not only once its whole turn ends.
            if ((item.type === "user" || item.type === "synthetic") && item.delivery === "steer" && typeof payload.text === "string") {
              const { inboxID } = event.data
              // With files, skills or agents only OpenCode can hand it over: the step ends soon for it.
              if (payload.files?.length || payload.skills?.length || payload.agents?.length) bridge.requestDelivery(sessionID, inboxID)
              else {
                const pending = new AbortController()
                steering.set(inboxID, pending)
                background(bridge.steerSession(sessionID, inboxID, payload.text, pending.signal).finally(() => {
                  if (steering.get(inboxID) === pending) steering.delete(inboxID)
                }))
              }
            }
          } else if (event.type === "session.inbox.cancelled" || event.type === "session.inbox.delivery.changed") {
            const { inboxID } = event.data
            if (event.type === "session.inbox.cancelled" || event.data.delivery === "queue") {
              steering.get(inboxID)?.abort()
              bridge.cancelDelivery(sessionID, inboxID, event.type === "session.inbox.cancelled")
            } else if (!steering.has(inboxID)) bridge.requestDelivery(sessionID, inboxID)
          } else if (event.type === "session.deleted") {
            latestUser.delete(sessionID)
            for (const profile of profiles.values()) {
              background(bridge.deleteSession(profile.id, sessionID))
              background(settings.forget(profile.id, sessionID))
            }
          } else if (event.type === "session.execution.succeeded") bridge.abandonToolStep(sessionID)
          else bridge.interruptSession(sessionID)
        } catch (error) {
          const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          console.warn("[codex-multiuser] OpenCode event handler failed", {
            eventType: event?.type,
            error: redactSecrets(message),
          })
        }
      }
    })())
    return cleanup
  } catch (error) {
    await cleanup()
    throw error
  }
}

export default Plugin.define({ id: "codex-multiuser", setup: setupCodex })
