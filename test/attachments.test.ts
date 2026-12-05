import { expect, test } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { AttachmentStore } from "../src/attachments.js"
import { CodexBridge } from "../src/codex-bridge.js"
import { resolvePluginDataDir } from "../src/registry.js"
import { serverFixture } from "./server-fixture.js"

const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
const pdf = Buffer.from("%PDF-1.4 example")

test("turn inputs use local images and private stored paths for PDF and long text; deleting cleans only that chat", async () => {
  const fixture = await serverFixture({})
  const paths = { homeDir: fixture.dir }
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths, selection: (_, model) => ({ model, fast: false }),
  })
  const prompt: LanguageModelV3CallOptions["prompt"] = [{
    role: "user", content: [
      { type: "file", data: image, mediaType: "image/png", filename: "../color.png" },
      { type: "file", data: pdf.toString("base64"), mediaType: "application/pdf", filename: "report.bin" },
      { type: "file", data: "data:text/plain,small%20note", mediaType: "text/plain", filename: "note.txt" },
      { type: "file", data: Buffer.from("x".repeat(32_001)), mediaType: "text/plain" },
      { type: "file", data: Buffer.from("binary"), mediaType: "application/octet-stream", filename: "data.bin" },
    ],
  }]
  const exec = async (session: string) => {
    const model = bridge.model(fixture.profile, "gpt-test")
    const { stream } = await model.doStream({ prompt, headers: { "x-opencode-session-id": session } })
    for await (const part of stream) expect(part.type).not.toBe("error")
  }
  try {
    await exec("../../chat-a")
    const staged = (await fixture.log()).find((message) => message.method === "turn/start").params.input[0].path
    await writeFile(staged, Buffer.from("edit"))
    await exec("../../chat-a")
    await exec("chat-b")
    const dataDir = await resolvePluginDataDir(paths, fixture.profile.id)
    const turn = (await fixture.log()).find((message) => message.method === "turn/start")
    const [picture, report, smallNote, longNote, binary] = turn.params.input
    const pdfPath = report.text.slice("Attached file: ".length)
    expect(picture.type).toBe("localImage")
    expect(picture.path.endsWith("-color.png")).toBe(true)
    expect(dirname(dirname(picture.path))).toBe(join(dataDir, "attachments"))
    expect(await readFile(picture.path)).toEqual(Buffer.from(image))
    expect(pdfPath.endsWith("-report.bin.pdf")).toBe(true)
    expect(await readFile(pdfPath)).toEqual(pdf)
    expect(smallNote.text).toBe("Attached text (note.txt):\nsmall note")
    expect((await readFile(longNote.text.slice("Attached file: ".length))).length).toBe(32_001)
    expect(await readFile(binary.text.slice("Attached file: ".length), "utf8")).toBe("binary")
    expect(await readdir(dirname(picture.path))).toHaveLength(4)
    await bridge.deleteSession(fixture.profile.id, "../../chat-a")
    expect(await readdir(join(dataDir, "attachments"))).toHaveLength(1)
    expect(await readdir(fixture.dir)).not.toContain(".codex")
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("a linked attachment directory is never used; images fall back to data but other files report the failure", async () => {
  const fixture = await serverFixture({})
  try {
    const paths = { homeDir: fixture.dir }
    const outside = join(fixture.dir, "other")
    const dataDir = await resolvePluginDataDir(paths, fixture.profile.id)
    await mkdir(outside)
    await mkdir(dataDir, { recursive: true })
    await symlink(outside, join(dataDir, "attachments"), "junction")
    const store = new AttachmentStore(paths)
    expect(await store.inputs(fixture.profile.id, "chat", [{ role: "user", content: [{ type: "file", data: image, mediaType: "image/png" }] }]))
      .toEqual([{ type: "image", url: `data:image/png;base64,${Buffer.from(image).toString("base64")}` }])
    await expect(store.inputs(fixture.profile.id, "chat", [{ role: "user", content: [{ type: "file", data: pdf, mediaType: "application/pdf" }] }]))
      .rejects.toThrow("linked attachment folder")
    await expect(store.inputs(fixture.profile.id, "chat", [{ role: "user", content: [
      { type: "file", data: new URL("file:///example/private"), mediaType: "application/pdf" },
    ] }])).rejects.toThrow("unsupported attachment reference")
    expect(await readdir(outside)).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("ephemeral generation removes staged attachments after unsubscribing", async () => {
  const fixture = await serverFixture({})
  const paths = { homeDir: fixture.dir }
  const bridge = new CodexBridge(fixture.manager, {
    cwd: fixture.dir, paths, selection: (_, model) => ({ model, fast: false }),
  })
  try {
    await bridge.model(fixture.profile, "gpt-test").doGenerate({ prompt: [{ role: "user", content: [
      { type: "file", data: image, mediaType: "image/png" },
    ] }] })
    const dataDir = await resolvePluginDataDir(paths, fixture.profile.id)
    expect(await readdir(join(dataDir, "attachments"))).toEqual([])
    const log = await fixture.log()
    expect(log.some((message) => message.method === "thread/start" && message.params.ephemeral)).toBe(true)
    expect(log.some((message) => message.method === "thread/unsubscribe")).toBe(true)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})
