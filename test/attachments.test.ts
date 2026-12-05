import { expect, test } from "bun:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { AttachmentStore } from "../src/attachments.js"
import { CodexBridge } from "../src/codex-bridge.js"
import { resolveAttachmentDataDir, resolvePluginDataDir } from "../src/registry.js"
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
    const dataDir = await resolveAttachmentDataDir(paths, fixture.profile.id)
    const turn = (await fixture.log()).find((message) => message.method === "turn/start")
    const [picture, report, smallNote, longNote, binary] = turn.params.input
    const pdfPath = report.text.slice("Attached file: ".length)
    expect(picture.type).toBe("localImage")
    expect(picture.path.endsWith("-color.png")).toBe(true)
    expect(dirname(dirname(picture.path))).toBe(join(dataDir, "attachments"))
    expect(await readFile(picture.path)).toEqual(Buffer.from(image))
    expect(report).toEqual({ type: "text", text: `Attached file: ${pdfPath}`, text_elements: [] })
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
    const dataDir = await resolveAttachmentDataDir(paths, fixture.profile.id)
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
    const dataDir = await resolveAttachmentDataDir(paths, fixture.profile.id)
    expect(await readdir(join(dataDir, "attachments"))).toEqual([])
    const log = await fixture.log()
    expect(log.some((message) => message.method === "thread/start" && message.params.ephemeral)).toBe(true)
    expect(log.some((message) => message.method === "thread/unsubscribe")).toBe(true)
  } finally {
    await bridge.dispose()
    await fixture.dispose()
  }
})

test("Windows stages attachments under LOCALAPPDATA (quoting spaces in text input); other platforms use plugin data dir", async () => {
  const fixture = await serverFixture({})
  const workspace = join(fixture.dir, "workspace")
  const localAppData = join(fixture.dir, "Local AppData")
  await mkdir(workspace)
  await mkdir(localAppData)
  const winPaths = { homeDir: fixture.dir, env: { LOCALAPPDATA: localAppData }, platform: "win32" as const }
  const linuxPaths = { homeDir: fixture.dir, env: {}, platform: "linux" as const }
  const winBridge = new CodexBridge(fixture.manager, {
    cwd: workspace, paths: winPaths, selection: (_, model) => ({ model, fast: false }),
  })
  const linuxBridge = new CodexBridge(fixture.manager, {
    cwd: workspace, paths: linuxPaths, selection: (_, model) => ({ model, fast: false }),
  })
  const prompt: LanguageModelV3CallOptions["prompt"] = [{
    role: "user", content: [
      { type: "file", data: image, mediaType: "image/png", filename: "shot.png" },
      { type: "file", data: pdf, mediaType: "application/pdf", filename: "brief.pdf" },
    ],
  }]
  try {
    for await (const part of (await winBridge.model(fixture.profile, "gpt-test").doStream({
      prompt, headers: { "x-opencode-session-id": "win-chat" },
    })).stream) expect(part.type).not.toBe("error")

    for await (const part of (await linuxBridge.model(fixture.profile, "gpt-test").doStream({
      prompt, headers: { "x-opencode-session-id": "linux-chat" },
    })).stream) expect(part.type).not.toBe("error")

    const turns = (await fixture.log()).filter((message) => message.method === "turn/start")
    const [winImage, winPdf] = turns[0].params.input
    const [linuxImage, linuxPdf] = turns[1].params.input

    const expectedWinRoot = join(localAppData, "opencode", "codex-multiuser", fixture.profile.id, "attachments")
    const expectedLinuxRoot = join(await resolvePluginDataDir(linuxPaths, fixture.profile.id), "attachments")

    expect(winImage.type).toBe("localImage")
    expect(dirname(dirname(winImage.path))).toBe(expectedWinRoot)
    expect(winImage.path.startsWith(workspace)).toBe(false)
    expect(winPdf.type).toBe("text")
    expect(winPdf.text_elements).toEqual([])
    const quotedWinPdf = winPdf.text.slice("Attached file: ".length)
    expect(quotedWinPdf.startsWith("\"") && quotedWinPdf.endsWith("\"")).toBe(true)
    const unquotedWinPdf = quotedWinPdf.slice(1, -1)
    expect(dirname(dirname(unquotedWinPdf))).toBe(expectedWinRoot)
    expect(await readFile(unquotedWinPdf)).toEqual(pdf)

    expect(linuxImage.type).toBe("localImage")
    expect(dirname(dirname(linuxImage.path))).toBe(expectedLinuxRoot)
    expect(linuxPdf.type).toBe("text")
    expect(linuxPdf.text_elements).toEqual([])
    const linuxPdfPath = linuxPdf.text.slice("Attached file: ".length)
    expect(dirname(dirname(linuxPdfPath))).toBe(expectedLinuxRoot)
    expect(await readFile(linuxPdfPath)).toEqual(pdf)

    await expect(resolveAttachmentDataDir({
      homeDir: fixture.dir,
      env: { LOCALAPPDATA: join(fixture.dir, ".codex") },
      platform: "win32",
    }, fixture.profile.id)).rejects.toThrow("Codex home")

    await winBridge.deleteSession(fixture.profile.id, "win-chat")
    expect(await readdir(expectedWinRoot)).toEqual([])
    expect(await readdir(workspace)).toEqual([])
  } finally {
    await winBridge.dispose()
    await linuxBridge.dispose()
    await fixture.dispose()
  }
})
