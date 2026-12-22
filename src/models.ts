import { Model, Provider } from "@opencode/plugin"
import { join } from "node:path"
import type { ModelInfo } from "./protocol.js"
import { resolvePluginDataDir, withFileLock, writePrivateJson, type ProfileInfo, type ResolveProfilesOptions } from "./registry.js"
import type { ServerManager } from "./server-manager.js"
import { readPrivateJson } from "./thread-store.js"

// A virtual aisdk package ID: OpenCode resolves it through this plugin's sdk/language hooks instead of npm.
export const PACKAGE_ID = "aisdk:codex-multiuser"
const CONTEXT_FALLBACK = 258_400
const OUTPUT_FALLBACK = 128_000
const CACHE_MS = 6 * 60 * 60_000
const FALLBACK: ModelInfo = {
  id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", hidden: false,
  defaultReasoningEffort: "low", inputModalities: ["text", "image"], isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: "low" }],
}

interface ModelCache {
  codexHome: string
  fetchedAt: number
  models: readonly ModelInfo[]
  contexts: Record<string, number>
}

interface Entry {
  cache: ModelCache
  pending?: Promise<boolean>
  epoch: number
}

function isModel(value: unknown): value is ModelInfo {
  const model = value as ModelInfo | null
  return !!model && typeof model.id === "string" && typeof model.model === "string" && !model.hidden &&
    typeof model.defaultReasoningEffort === "string" && Array.isArray(model.supportedReasoningEfforts)
}

function hasFast(model: ModelInfo): boolean {
  return model.serviceTiers?.some((tier) => tier.id === "priority") ?? false
}

export class ModelCatalog {
  private readonly profiles = new Map<string, Entry>()

  constructor(
    private readonly paths: ResolveProfilesOptions,
    private readonly servers: ServerManager,
    private readonly changed: (profileId: string) => void,
  ) {}

  private entry(profile: ProfileInfo): Entry {
    let entry = this.profiles.get(profile.id)
    if (!entry || entry.cache.codexHome !== profile.codexHome) {
      entry = { cache: { codexHome: profile.codexHome, fetchedAt: 0, models: [], contexts: {} }, epoch: 0 }
      this.profiles.set(profile.id, entry)
    }
    return entry
  }

  private async cachePath(profile: ProfileInfo): Promise<string> {
    return join(await resolvePluginDataDir(this.paths, profile.id), "models.json")
  }

  private async read(path: string, profile: ProfileInfo): Promise<ModelCache | undefined> {
    const stored = await readPrivateJson(path) as Partial<ModelCache> | undefined
    if (stored?.codexHome !== profile.codexHome || !Array.isArray(stored.models) || typeof stored.fetchedAt !== "number") return
    const contexts = Object.fromEntries(Object.entries(stored.contexts ?? {}).filter(([, value]) => Number.isSafeInteger(value) && value > 0))
    return { codexHome: profile.codexHome, models: stored.models.filter(isModel), fetchedAt: stored.fetchedAt, contexts }
  }

  async load(profile: ProfileInfo): Promise<void> {
    const entry = this.entry(profile)
    const cached = await this.cachePath(profile).then((path) => this.read(path, profile)).catch(() => undefined)
    if (cached) entry.cache = cached
  }

  remove(id: string) {
    this.profiles.delete(id)
  }

  async settle(profile: ProfileInfo): Promise<void> {
    await this.profiles.get(profile.id)?.pending?.catch(() => {})
  }

  invalidate(profile: ProfileInfo): void {
    const entry = this.entry(profile)
    entry.epoch++
    entry.pending = undefined
    entry.cache = { ...entry.cache, models: [], fetchedAt: 0 }
    this.changed(profile.id)
  }

  /** How many models the profile offers now. */
  count(profile: ProfileInfo): number {
    return this.models(profile).length
  }

  /**
   * Asks Codex for the profile's models when the kept list is older than the cache time, or always
   * with `force`. False when Codex listed none, or the profile changed meanwhile: the kept list stays.
   */
  refresh(profile: ProfileInfo, force = false): Promise<boolean> {
    const entry = this.entry(profile)
    if (entry.pending) return entry.pending
    if (!force && Date.now() - entry.cache.fetchedAt < CACHE_MS) return Promise.resolve(true)
    const epoch = entry.epoch
    const pending = this.fetch(profile).then(async (models) => {
      if (!models.length || this.profiles.get(profile.id) !== entry || epoch !== entry.epoch) return false
      const same = JSON.stringify(entry.cache.models) === JSON.stringify(models)
      entry.cache = { ...entry.cache, fetchedAt: Date.now(), models }
      if (!same) this.changed(profile.id)
      // The new list is in use already: failing to keep it on disk only means asking again next start.
      await this.cachePath(profile).then((path) => withFileLock(path, async () => {
        if (this.profiles.get(profile.id) !== entry || epoch !== entry.epoch) return
        const old = await this.read(path, profile)
        const contexts = { ...old?.contexts, ...entry.cache.contexts }
        await writePrivateJson(path, { ...entry.cache, contexts })
      })).catch(() => {})
      return true
    }).finally(() => {
      if (entry.pending === pending) entry.pending = undefined
    })
    entry.pending = pending
    return pending
  }

  private async fetch(profile: ProfileInfo): Promise<ModelInfo[]> {
    const lease = await this.servers.acquire(profile)
    try {
      const models = new Map<string, ModelInfo>()
      const cursors = new Set<string>()
      let cursor: string | null = null
      do {
        const page: { data: ModelInfo[]; nextCursor: string | null } = await lease.client.request("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) })
        for (const model of page.data.filter(isModel)) models.set(model.id, model)
        if (cursor) cursors.add(cursor)
        cursor = page.nextCursor
      } while (cursor && !cursors.has(cursor))
      return [...models.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    } finally {
      lease.release()
    }
  }

  async context(profile: ProfileInfo, model: string, window: number): Promise<void> {
    if (!Number.isSafeInteger(window) || window <= 0) return
    const entry = this.entry(profile)
    if (Object.hasOwn(entry.cache.contexts, model) && entry.cache.contexts[model] === window) return
    entry.cache.contexts = { ...entry.cache.contexts, [model]: window }
    this.changed(profile.id)
    const path = await this.cachePath(profile)
    await withFileLock(path, async () => {
      if (this.profiles.get(profile.id) !== entry) return
      const old = await this.read(path, profile) ?? entry.cache
      await writePrivateJson(path, { ...old, contexts: { ...old.contexts, ...entry.cache.contexts } })
    })
  }

  private models(profile: ProfileInfo): readonly ModelInfo[] {
    const models = this.entry(profile).cache.models
    return models.length ? models : [FALLBACK]
  }

  /** The context window reported to OpenCode for a model (its limit.context). */
  private window(profile: ProfileInfo, model: string): number {
    const { contexts } = this.entry(profile).cache
    return Object.hasOwn(contexts, model) ? contexts[model] : CONTEXT_FALLBACK
  }

  selection(profile: ProfileInfo, id: string, effort: string | undefined, fast: boolean) {
    const model = this.models(profile).find((candidate) => candidate.id === id || candidate.model === id)
    return {
      model: model?.model ?? id,
      effort: model?.supportedReasoningEfforts.some((variant) => variant.reasoningEffort === effort)
        ? effort : model?.defaultReasoningEffort ?? (effort || undefined),
      fast: fast && !!model && hasFast(model),
      contextWindow: this.window(profile, model?.model ?? id),
    }
  }

  entries(profile: ProfileInfo, generation: string): Model.Info[] {
    const providerId = Provider.ID.make(profile.id)
    return this.models(profile).map((model) => ({
      ...Model.Info.default(providerId, Model.ID.make(model.id)),
      modelID: Model.ID.make(model.model),
      name: model.displayName || model.id,
      package: PACKAGE_ID,
      capabilities: { tools: true, input: [...new Set([...(model.inputModalities ?? ["text"]), "pdf"])], output: ["text"] },
      variants: model.supportedReasoningEfforts.map(({ reasoningEffort, description }) => ({
        id: Model.VariantID.make(reasoningEffort),
        settings: { ...(description ? { description } : {}), codexReasoningEffort: reasoningEffort },
      })),
      settings: {
        codexMultiuserGeneration: generation,
        codexDefaultEffort: model.defaultReasoningEffort,
        codexFastAvailable: hasFast(model),
      },
      limit: { context: this.window(profile, model.model), output: OUTPUT_FALLBACK },
      cost: [],
    }))
  }
}
