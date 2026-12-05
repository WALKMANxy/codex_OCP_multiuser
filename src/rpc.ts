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
const removed = {
  type: "object", properties: { ...list.properties, deletedHome: bool },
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
  },
  events: {},
} as const)
