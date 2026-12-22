import { expect, test } from "bun:test"
import { ModelCatalog } from "../src/models.js"
import { serverFixture } from "./server-fixture.js"

test("a forced refresh asks again whatever the list's age; an empty answer keeps the list", async () => {
  const model = (id: string) => ({ id, model: id, displayName: id, isDefault: false, hidden: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] })
  const fixture = await serverFixture({ models: [] })
  let answer = [model("gpt-a")]
  let asked = 0
  let changes = 0
  const servers = { acquire: async () => ({ client: { request: async () => (asked++, { data: answer, nextCursor: null }) }, release: () => {} }) }
  const catalog = new ModelCatalog({ homeDir: fixture.dir }, servers as any, () => { changes++ })
  const ids = () => catalog.entries(fixture.profile, "g").map((entry) => String(entry.id))
  try {
    expect(await catalog.refresh(fixture.profile)).toBe(true)
    expect(await catalog.refresh(fixture.profile)).toBe(true)
    expect(asked).toBe(1)
    expect(await catalog.refresh(fixture.profile, true)).toBe(true)
    expect([asked, changes]).toEqual([2, 1])
    answer = [model("gpt-b"), model("gpt-a")]
    expect(await catalog.refresh(fixture.profile, true)).toBe(true)
    expect(ids()).toEqual(["gpt-b", "gpt-a"])
    expect([changes, catalog.count(fixture.profile)]).toEqual([2, 2])
    answer = []
    expect(await catalog.refresh(fixture.profile, true)).toBe(false)
    expect(ids()).toEqual(["gpt-b", "gpt-a"])
  } finally {
    await fixture.dispose()
  }
})

test("the model catalog exposes supported efforts and Fast, and caches learned limits by profile", async () => {
  const model = {
    id: "sol", model: "gpt-test", displayName: "Sol", isDefault: true, hidden: false,
    defaultReasoningEffort: "low", inputModalities: ["text", "image"],
    supportedReasoningEfforts: [
      { reasoningEffort: "low" }, { reasoningEffort: "ultra", description: "Automatic task delegation" },
    ],
    serviceTiers: [{ id: "priority", name: "Fast" }],
  }
  const fixture = await serverFixture({ models: [model, { ...model, id: "hidden", hidden: true }] })
  const paths = { homeDir: fixture.dir }
  const catalog = new ModelCatalog(paths, fixture.manager, () => {})
  try {
    expect(catalog.entries(fixture.profile, "initial")[0].id).toBe("gpt-6.2-sol")
    await Promise.all([catalog.refresh(fixture.profile), catalog.refresh(fixture.profile)])
    const [sol] = catalog.entries(fixture.profile, "live")
    expect(sol.variants.map(({ id }) => id)).toEqual(["low", "ultra"])
    expect(sol.settings).toMatchObject({ codexDefaultEffort: "low", codexFastAvailable: true })
    expect(catalog.selection(fixture.profile, "gpt-test", "ultra", true)).toEqual({ model: "gpt-test", effort: "ultra", fast: true, contextWindow: 258_400 })
    expect(catalog.selection(fixture.profile, "gpt-test", "unsupported", false).effort).toBe("low")
    await catalog.context(fixture.profile, "gpt-test", 300_000)
    const reloaded = new ModelCatalog(paths, fixture.manager, () => {})
    await reloaded.load(fixture.profile)
    await reloaded.refresh(fixture.profile)
    expect(reloaded.entries(fixture.profile, "cached")[0].limit.context).toBe(300_000)
    expect(reloaded.selection(fixture.profile, "sol", "low", false).contextWindow).toBe(300_000)
    expect((await fixture.log()).filter((message) => message.method === "model/list")).toHaveLength(1)
  } finally {
    await fixture.dispose()
  }
})
