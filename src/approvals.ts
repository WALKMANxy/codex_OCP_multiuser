import type { ThreadItem } from "./protocol.js"

export type ApprovalMethod = "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" |
  "item/permissions/requestApproval" | "mcpServer/elicitation/request" | "item/tool/requestUserInput"
export type Decision = "accept" | "decline" | "cancel"
export type Action = "codex.execute" | "codex.stdin" | "codex.network" | "codex.edit" | "codex.permissions" |
  "codex.mcp" | "codex.question" | "codex.tool"

type Requirement = { action: Action; resources: string[]; save?: boolean }

export interface ApprovalInput {
  sessionID: string
  agent?: string
  action: Action
  resources: string[]
  save?: string[]
  metadata: Record<string, unknown>
  source: { type: "tool"; messageID: string; id: string }
}

export function isApproval(method: string): method is ApprovalMethod {
  return method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" ||
    method === "item/permissions/requestApproval" || method === "mcpServer/elicitation/request" || method === "item/tool/requestUserInput"
}

type RecordValue = Record<string, unknown>

export function record(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined
}

function strings(values: unknown): string[] {
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string" && !!value.trim()) : []
}

function permissionRequirements(permissions: unknown): Requirement[] | undefined {
  const requested = record(permissions)
  if (!requested) return
  const requirements: Requirement[] = []
  const files = record(requested.fileSystem)
  if (files) {
    const read = strings(files.read).map((path) => `read ${path}`)
    const write = strings(files.write).map((path) => `write ${path}`)
    const entries = Array.isArray(files.entries) ? files.entries.map((entry) => {
      const rule = record(entry)
      const path = record(rule?.path)
      if (!rule || !path || typeof rule.access !== "string") return ""
      if (path.type === "path" && typeof path.path === "string") return `${rule.access} ${path.path}`
      if (path.type === "glob_pattern" && typeof path.pattern === "string") return `${rule.access} ${path.pattern}`
      const special = record(path.value)
      if (path.type === "special" && typeof special?.kind === "string") {
        return `${rule.access} :${special.kind}${typeof special.subpath === "string" ? `/${special.subpath}` : ""}`
      }
      return ""
    }) : []
    if (entries.some((entry) => !entry) || (Array.isArray(files.read) && files.read.length !== read.length) ||
        (Array.isArray(files.write) && files.write.length !== write.length)) return
    const resources = [...new Set([...read, ...write, ...entries])]
    if (resources.length) requirements.push({ action: "codex.permissions", resources, save: entries.length === 0 })
  }
  if (record(requested.network)?.enabled === true) requirements.push({ action: "codex.network", resources: ["network access"], save: false })
  return requirements
}

export interface Approval {
  requirements: Requirement[]
  metadata: RecordValue
}

export function approvalFor(method: ApprovalMethod, params: RecordValue, item?: ThreadItem): Approval | undefined {
  const metadata: RecordValue = { reason: params.reason ?? null }
  if (method === "item/commandExecution/requestApproval" && item?.type === "commandExecution") {
    if (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes("accept")) return
    metadata.cwd = params.cwd ?? item.cwd
    metadata.commandActions = params.commandActions ?? []
    const command = params.command ?? item.command
    const network = record(params.networkApprovalContext)
    if (network && (typeof network.host !== "string" || !network.host.trim())) return
    if (typeof command !== "string" || !command.trim()) return
    const kind = params.kind ?? "command"
    if (kind !== "command" && kind !== "humanCommand" && kind !== "writeStdin") return
    const requirements: Requirement[] = network
      ? [{ action: "codex.network", resources: [network.host as string] }]
      : [{ action: kind === "writeStdin" ? "codex.stdin" : "codex.execute", resources: [command] }]
    if (params.additionalPermissions) {
      const extras = permissionRequirements(params.additionalPermissions)
      if (!extras?.length) return
      requirements.push(...extras)
    }
    return { requirements, metadata: { ...metadata, ...(network ? { command, network } : {}) } }
  }
  if (method === "item/fileChange/requestApproval" && item?.type === "fileChange" && Array.isArray(item.changes)) {
    const resources = item.changes.map((change) => change?.path)
    if (resources.some((path) => typeof path !== "string" || !path.trim())) return
    if (typeof params.grantRoot === "string" && params.grantRoot.trim()) resources.push(params.grantRoot)
    return resources.length ? { requirements: [{ action: "codex.edit", resources, save: !params.grantRoot }], metadata: { ...metadata, changes: item.changes } } : undefined
  }
  if (method === "item/permissions/requestApproval") {
    const requirements = permissionRequirements(params.permissions)
    return requirements?.length ? { requirements, metadata: { ...metadata, cwd: params.cwd, permissions: params.permissions } } : undefined
  }
  if (method === "mcpServer/elicitation/request" && typeof params.serverName === "string" && params.serverName.trim()) {
    return {
      requirements: [{ action: "codex.mcp", resources: [params.serverName], save: false }],
      metadata: { message: params.message ?? params.description, mode: params.mode, ...(params.mode === "url" ? { url: params.url } : {}) },
    }
  }
  if (method === "item/tool/requestUserInput" && Array.isArray(params.questions) && params.questions.length) {
    return { requirements: [{ action: "codex.question", resources: ["question"], save: false }], metadata: {} }
  }
}

export function approvalReply(method: ApprovalMethod, params: RecordValue, decision: Decision) {
  switch (method) {
    case "item/permissions/requestApproval": {
      const requested = record(params.permissions)
      const permissions = decision === "accept" ? {
        ...(requested?.network ? { network: requested.network } : {}),
        ...(requested?.fileSystem ? { fileSystem: requested.fileSystem } : {}),
      } : {}
      return { permissions, scope: "turn" }
    }
    case "mcpServer/elicitation/request":
      return { action: decision, content: null, _meta: null }
    case "item/tool/requestUserInput":
      return { answers: {} }
    default:
      return { decision }
  }
}
