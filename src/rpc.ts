import { Rpc } from "@opencode/plugin/rpc"

const str = { type: "string" } as const
const bool = { type: "boolean" } as const
const nullableString = { type: ["string", "null"] } as const
const profile = {
  type: "object",
  properties: { id: str, name: str, codexHome: str, kind: { enum: ["default", "config", "custom", "discovered"] }, removable: bool },
  required: ["id", "name", "codexHome", "kind", "removable"],
  additionalProperties: false,
} as const
const list = {
  type: "object",
  properties: { profiles: { type: "array", items: profile } },
  required: ["profiles"],
  additionalProperties: false,
} as const
const profileInput = {
  type: "object",
  properties: { profileId: str },
  required: ["profileId"],
  additionalProperties: false,
} as const
const sessionInput = {
  type: "object",
  properties: { ...profileInput.properties, sessionID: str },
  required: ["profileId", "sessionID"],
  additionalProperties: false,
} as const
/** A subagent or a command running now in a chat (live status; never stored). */
const activityItem = {
  type: "object",
  properties: {
    id: str, kind: { type: "string", enum: ["subagent", "command"] }, label: str, description: str, agent: str,
    startedAt: { type: "number" }, tools: { type: "number" }, lastAction: str, quietSince: { type: "number" },
  },
  required: ["id", "kind", "label", "startedAt", "tools"],
  additionalProperties: false,
} as const
const activityList = { type: "array", items: activityItem } as const
const removed = {
  type: "object", properties: { ...list.properties, deletedHome: bool, stoppedCommands: { type: "array", items: str } },
  required: ["profiles", "deletedHome"], additionalProperties: false,
} as const
const ok = { type: "object", properties: { ok: bool }, required: ["ok"], additionalProperties: false } as const
const fast = { type: "object", properties: { fast: bool }, required: ["fast"], additionalProperties: false } as const
const mode = { type: "string", enum: ["ask", "auto", "full-access", "plan"] } as const
const chat = {
  type: "object", properties: { fast: bool, mode, codeMode: bool, activeCodeMode: bool, resetRequired: bool },
  required: ["fast", "mode", "codeMode"], additionalProperties: false,
} as const
const login = {
  type: "object",
  properties: {
    phase: { enum: ["idle", "starting", "awaiting_browser", "verifying", "succeeded", "cancelled", "failed"] },
    url: str, userCode: str, message: str,
  },
  required: ["phase"],
  additionalProperties: false,
} as const

const num = { type: "number" } as const
const nullableNumber = { type: ["number", "null"] } as const
const usageWindow = {
  type: ["object", "null"],
  properties: { usedPercent: num, windowMinutes: nullableNumber, resetsAt: nullableNumber },
  required: ["usedPercent", "windowMinutes", "resetsAt"],
  additionalProperties: false,
} as const
const usage = {
  type: "object",
  properties: {
    profileId: str, fetchedAt: num, primary: usageWindow, secondary: usageWindow, planType: nullableString,
    credits: {
      type: ["object", "null"],
      properties: { hasCredits: bool, unlimited: bool, balance: nullableString },
      required: ["hasCredits", "unlimited", "balance"],
      additionalProperties: false,
    },
    resetCredits: num, limitReached: nullableString, error: nullableString,
  },
  required: ["profileId", "fetchedAt", "primary", "secondary", "planType", "credits", "resetCredits", "limitReached", "error"],
  additionalProperties: false,
} as const
const chatDefaults = {
  type: "object",
  properties: { codeMode: bool, mode, fast: bool, remember: bool },
  required: ["codeMode", "mode", "fast", "remember"],
  additionalProperties: false,
} as const
const chatDefaultsPatch = {
  type: "object",
  properties: { codeMode: bool, mode, fast: bool, remember: bool },
  additionalProperties: false,
} as const
const suggestion = {
  type: "object",
  properties: { id: str, codexHome: str, error: nullableString },
  required: ["id", "codexHome", "error"],
  additionalProperties: false,
} as const

export const CodexMultiuserRpc = Rpc.define({
  id: "codex-multiuser",
  methods: {
    listProfiles: { input: { type: "object", additionalProperties: false }, output: list },
    addProfile: {
      input: { type: "object", properties: { name: str, id: str, codexHome: str }, additionalProperties: false },
      output: profile,
    },
    removeProfile: {
      input: { ...profileInput, properties: { ...profileInput.properties, deleteHome: bool } },
      output: removed,
    },
    accountStatus: {
      input: profileInput,
      output: {
        type: "object",
        properties: { type: nullableString, email: nullableString, plan: nullableString, signInRequired: bool },
        required: ["type", "email", "plan", "signInRequired"],
        additionalProperties: false,
      },
    },
    startLogin: {
      input: {
        ...profileInput,
        properties: { ...profileInput.properties, method: { enum: ["chatgpt", "chatgptDeviceCode", "apiKey"] }, apiKey: str },
        required: ["profileId", "method"],
      },
      output: login,
    },
    loginState: { input: profileInput, output: login },
    cancelLogin: { input: profileInput, output: ok },
    logout: {
      input: { ...profileInput, properties: { ...profileInput.properties, confirmDefault: bool } },
      output: ok,
    },
    chatState: { input: sessionInput, output: chat },
    setMode: {
      input: { ...sessionInput, properties: { ...sessionInput.properties, mode }, required: ["profileId", "sessionID", "mode"] },
      output: chat,
    },
    setCodeMode: {
      input: { ...sessionInput, properties: { ...sessionInput.properties, codeMode: bool }, required: ["profileId", "sessionID", "codeMode"] },
      output: chat,
    },
    sandboxReadiness: {
      input: profileInput,
      output: { type: "object", properties: { status: { type: "string", enum: ["ready", "notConfigured", "updateRequired", "unknown"] } }, required: ["status"], additionalProperties: false },
    },
    setupSandbox: {
      input: { ...profileInput, properties: { ...profileInput.properties, mode: { type: "string", enum: ["elevated", "unelevated"] } }, required: ["profileId", "mode"] },
      output: ok,
    },
    setFast: {
      input: { ...sessionInput, properties: { ...sessionInput.properties, fast: bool }, required: ["profileId", "sessionID", "fast"] },
      output: fast,
    },
    resetSession: { input: sessionInput, output: ok },
    compactSession: { input: sessionInput, output: ok },
    /** Asks every profile's Codex for its models now; `updated` is false when it gave no list. */
    refreshModels: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          profiles: {
            type: "array",
            items: {
              type: "object",
              properties: {
                profileId: { type: "string" },
                name: { type: "string" },
                updated: { type: "boolean" },
                modelCount: { type: "number" },
              },
              required: ["profileId", "name", "updated", "modelCount"],
              additionalProperties: false,
            },
          },
        },
        required: ["profiles"],
        additionalProperties: false,
      },
    },
    getUsage: {
      input: { ...profileInput, properties: { ...profileInput.properties, force: bool } },
      output: usage,
    },
    stopCommand: {
      input: { ...sessionInput, properties: { ...sessionInput.properties, id: str }, required: ["profileId", "sessionID", "id"] },
      output: ok,
    },
    getActivity: {
      input: sessionInput,
      output: { type: "object", properties: { items: activityList }, required: ["items"], additionalProperties: false },
    },
    /** Commands running in a profile's chats: removing the profile stops them. */
    runningCommands: {
      input: profileInput,
      output: { type: "object", properties: { commands: { type: "array", items: str } }, required: ["commands"], additionalProperties: false },
    },
    getChatDefaults: { input: { type: "object", additionalProperties: false }, output: chatDefaults },
    setChatDefaults: { input: chatDefaultsPatch, output: chatDefaults },
    suggestProfile: {
      input: { type: "object", properties: { name: str, id: str }, additionalProperties: false },
      output: suggestion,
    },
  },
  events: {
    usageChanged: { schema: usage },
    activityChanged: {
      schema: {
        type: "object",
        properties: { profileId: str, sessionID: str, items: activityList },
        required: ["profileId", "sessionID", "items"],
        additionalProperties: false,
      },
    },
    loginChanged: {
      schema: { ...login, properties: { ...login.properties, profileId: str }, required: ["profileId", "phase"] },
    },
    profilesChanged: {
      schema: {
        type: "object",
        properties: { reason: { type: "string", enum: ["added", "removed", "updated"] } },
        required: ["reason"],
        additionalProperties: false,
      },
    },
  },
} as const)
