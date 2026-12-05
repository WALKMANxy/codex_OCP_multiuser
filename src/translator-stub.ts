import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

// Temporary stand-in for the item translator while it is developed separately.
export class TurnTranslator {
  private readonly open = new Map<string, "text" | "reasoning">()
  constructor(private readonly scope: { threadId: string; turnId?: string }) {}

  handle(method: string, params: unknown): LanguageModelV3StreamPart[] {
    const data = params as { threadId?: string; turnId?: string; itemId?: string; delta?: string } | null
    if (!data?.itemId || typeof data.delta !== "string" || data.threadId !== this.scope.threadId ||
      (this.scope.turnId && data.turnId !== this.scope.turnId)) return []
    const kind = method === "item/agentMessage/delta" ? "text"
      : method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta" ? "reasoning" : undefined
    if (!kind) return []
    const id = `${data.itemId}:${kind}`
    const parts: LanguageModelV3StreamPart[] = []
    if (!this.open.has(id)) {
      this.open.set(id, kind)
      parts.push({ type: `${kind}-start`, id })
    }
    parts.push({ type: `${kind}-delta`, id, delta: data.delta })
    return parts
  }

  finish(): LanguageModelV3StreamPart[] {
    const parts = [...this.open].map(([id, kind]): LanguageModelV3StreamPart => ({ type: `${kind}-end`, id }))
    this.open.clear()
    return parts
  }
}
