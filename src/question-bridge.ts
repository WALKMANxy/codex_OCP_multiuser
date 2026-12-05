import type { LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import { record } from "./approvals.js"
import { toolResponse } from "./tool-relay.js"

interface Question {
  header: string
  question: string
  options: { label: string; description: string }[]
  custom?: boolean
  multiple?: boolean
}

interface QuestionPlan {
  questions: Question[]
  reply(output: LanguageModelV3ToolResultOutput | undefined): unknown
}

function answers(output: LanguageModelV3ToolResultOutput | undefined, questions: Question[]): string[][] {
  const result = toolResponse(output)
  if (!result.success) return []
  const structured = output?.type === "json" ? output.value : undefined
  const rows = Array.isArray(structured) ? structured : record(structured)?.answers
  if (Array.isArray(rows) && rows.every((row) => Array.isArray(row) && row.every((answer) => typeof answer === "string"))) return rows
  const text = result.contentItems.flatMap((part) => part.type === "inputText" ? [part.text] : []).join("\n")
  const prefix = "User has answered your questions: "
  const suffix = ". You can now continue with the user's answers in mind."
  if (!text.startsWith(prefix) || !text.endsWith(suffix)) return []
  const body = text.slice(prefix.length, -suffix.length)
  let position = 0
  return questions.map((question, index) => {
    const head = `"${question.question}"="`
    if (!body.startsWith(head, position)) return []
    const start = position + head.length
    const next = questions[index + 1]
    const end = next ? body.indexOf(`", "${next.question}"="`, start) : body.length - 1
    if (end < start || body[end] !== '"') return []
    position = end + 3
    const value = body.slice(start, end)
    if (!value || value === "Unanswered") return []
    if (!question.multiple || question.options.some((option) => option.label === value)) return [value]
    const options = question.options.map((option) => option.label).sort((a, b) => b.length - a.length)
    const selected: string[] = []
    let remaining = value
    while (remaining) {
      const label = options.find((option) => remaining === option || remaining.startsWith(`${option}, `))
      if (!label) return []
      selected.push(label)
      remaining = remaining.slice(label.length + 2)
    }
    return selected
  })
}

export function nativeQuestions(raw: unknown): QuestionPlan | undefined {
  if (!Array.isArray(raw)) return
  const rows: { id: string; question: Question }[] = []
  for (const value of raw) {
    const row = record(value)
    // The question tool persists responses in OpenCode history; it cannot collect secrets.
    if (!row || row.isSecret || typeof row.id !== "string" || typeof row.question !== "string") continue
    const options = Array.isArray(row.options) ? row.options.flatMap((option) => {
      const item = record(option)
      return typeof item?.label === "string" ? [{ label: item.label, description: typeof item.description === "string" ? item.description : "" }] : []
    }) : []
    rows.push({ id: row.id, question: {
      header: typeof row.header === "string" ? row.header : "Codex", question: row.question, options,
      custom: row.isOther === true || options.length === 0,
    } })
  }
  if (!rows.length) return
  const questions = rows.map((row) => row.question)
  return {
    questions,
    reply: (output) => {
      const values = answers(output, questions)
      return { answers: Object.fromEntries(rows.flatMap(({ id, question }, index) => {
        const selected = (values[index] ?? []).filter((answer) => question.custom || question.options.some((option) => option.label === answer))
        return selected.length ? [[id, { answers: selected }]] : []
      })) }
    },
  }
}

export function mcpQuestions(schema: unknown): QuestionPlan | undefined {
  const source = record(schema)
  const properties = record(source?.properties)
  if (!properties || source?.type !== "object") return
  const required = new Set(Array.isArray(source.required) ? source.required : [])
  const fields: { key: string; question: Question; convert: (values: string[]) => unknown }[] = []
  for (const [key, raw] of Object.entries(properties)) {
    const field = record(raw)
    if (!field) return
    const multiple = field.type === "array"
    const item = multiple ? record(field.items) : field
    const kind = item?.type
    if (field.writeOnly === true || field.format === "password" || !item ||
        (kind !== "string" && kind !== "number" && kind !== "integer" && kind !== "boolean")) return
    const choices = kind === "boolean" ? [true, false] : Array.isArray(item.enum) ? item.enum : undefined
    const labels = new Map(choices?.filter((value) => typeof value === kind).map((value) => [String(value), value]) ?? [])
    if (choices && labels.size !== choices.length || multiple && !labels.size) return
    const convert = (value: string): unknown => {
      if (labels.size) return labels.get(value)
      if (kind === "string") return value
      if (!value.trim()) return undefined
      const number = Number(value)
      return Number.isFinite(number) && (kind !== "integer" || Number.isInteger(number)) ? number : undefined
    }
    fields.push({
      key,
      question: {
        header: "MCP request", question: String(field.title ?? field.description ?? key),
        options: [...labels.keys()].map((label) => ({ label, description: "" })), custom: !labels.size, multiple,
      },
      convert: (values) => multiple ? values.map(convert).filter((value) => value !== undefined) : values.length ? convert(values[0]) : undefined,
    })
  }
  if (!fields.length) return
  const questions = fields.map((field) => field.question)
  return {
    questions,
    reply: (output) => {
      const values = answers(output, questions)
      const content = Object.fromEntries(fields.flatMap(({ key, convert }, index) => {
        const value = convert(values[index] ?? [])
        return value !== undefined && (!Array.isArray(value) || value.length) ? [[key, value]] : []
      }))
      const accepted = values.length > 0 && [...required].every((key) => typeof key === "string" && Object.hasOwn(content, key))
      return { action: accepted ? "accept" : "cancel", content: accepted ? content : null, _meta: null }
    },
  }
}
