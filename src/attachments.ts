import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { extname, isAbsolute, join, relative, win32 } from "node:path"
import { promisify } from "node:util"
import type { LanguageModelV3FilePart, LanguageModelV3Message } from "@ai-sdk/provider"
import { samePath } from "./app-server-client.js"
import { windowsAccount } from "./private-fs.js"
import type { UserInput } from "./protocol.js"
import { resolveAttachmentDataDir, type ResolveProfilesOptions } from "./registry.js"

export type UserMessage = Extract<LanguageModelV3Message, { role: "user" }>
const MAX_INLINE_TEXT = 32_000
const extensions: Readonly<Record<string, string>> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg",
  "application/pdf": ".pdf", "application/json": ".json", "text/plain": ".txt", "text/markdown": ".md", "text/csv": ".csv",
}
const runCommand = promisify(execFile)

export function textInput(text: string): UserInput {
  return { type: "text", text, text_elements: [] }
}

function formatFileReference(path: string): string {
  if (/[\x00-\x1f]/.test(path)) return JSON.stringify(path)
  return /\s/.test(path) && !path.includes('"') ? `"${path}"` : path
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

async function statEntry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

function attachmentData(data: LanguageModelV3FilePart["data"]): Uint8Array | URL {
  if (data instanceof Uint8Array) return data
  const raw = data instanceof URL ? data.href : data
  if (/^https?:\/\//i.test(raw)) return new URL(raw)
  const url = /^data:([^,]*),(.*)$/is.exec(raw)
  if (url && !/;base64$/i.test(url[1])) {
    const bytes = Buffer.from(url[2], "utf8")
    let written = 0
    for (let cursor = 0; cursor < bytes.length; cursor++) {
      if (bytes[cursor] === 37 && cursor + 2 < bytes.length) {
        const hex = bytes.toString("ascii", cursor + 1, cursor + 3)
        if (/^[0-9a-f]{2}$/i.test(hex)) {
          bytes[written++] = Number.parseInt(hex, 16)
          cursor += 2
          continue
        }
      }
      bytes[written++] = bytes[cursor]
    }
    return bytes.subarray(0, written)
  }
  const base64 = (url?.[2] ?? raw).replace(/\s/g, "")
  if (data instanceof URL && !url || !/^[a-z0-9+/_-]*={0,2}$/i.test(base64) || base64.length % 4 === 1) {
    throw new Error("OpenCode provided an unsupported attachment reference")
  }
  return Buffer.from(base64, "base64")
}

function safeFilename(filename: string | undefined, mediaType: string): string {
  const suffix = extensions[mediaType] ?? ""
  const base = (filename ? win32.basename(filename).replace(/[^\w.-]/g, "_").replace(/^[.]+|[.]+$/g, "").slice(-72) : "") || "attachment"
  if (mediaType === "application/pdf" && extname(base).toLowerCase() !== ".pdf") return `${base}.pdf`
  return extname(base) ? base : `${base}${suffix}`
}

async function checkDirectory(path: string, create: boolean): Promise<boolean> {
  let info = await statEntry(path)
  if (!info && create) {
    try {
      await mkdir(path, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    info = await lstat(path)
  }
  if (!info) return false
  if (!info.isDirectory() || !samePath(await realpath(path), path)) {
    throw new Error("Refusing to use a linked attachment folder")
  }
  if (create && process.platform !== "win32" && (info.mode & 0o777) !== 0o700) await chmod(path, 0o700)
  return true
}

export class AttachmentStore {
  constructor(private readonly paths: ResolveProfilesOptions) {}

  private async directory(profileId: string, chatKey: string, create: boolean): Promise<string | undefined> {
    const profileDir = await resolveAttachmentDataDir(this.paths, profileId)
    if (create) await mkdir(profileDir, { recursive: true, mode: 0o700 })
    if (!await checkDirectory(profileDir, false)) return
    const root = join(profileDir, "attachments")
    if (!await checkDirectory(root, create)) return
    if (create && process.platform === "win32") {
      const rel = relative(homedir(), root)
      if (rel === ".." || rel.startsWith("..\\") || isAbsolute(rel)) {
        const user = windowsAccount()
        if (!user) throw new Error("Could not identify the Windows owner of Codex attachments")
        await runCommand("icacls", [root, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], {
          windowsHide: true, timeout: 10_000,
        })
      }
    }
    const folder = join(root, createHash("sha256").update(chatKey).digest("hex"))
    return await checkDirectory(folder, create) ? folder : undefined
  }

  private async save(directory: string, name: string, bytes: Uint8Array): Promise<string> {
    const digest = createHash("sha256").update(bytes).digest("hex")
    const target = join(directory, `${digest}-${name}`)
    const existing = await statEntry(target)
    if (existing && (!existing.isFile() || existing.nlink > 1)) {
      throw new Error("The existing Codex attachment is not a private regular file")
    }
    const temporary = join(directory, `${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
    return target
  }

  async inputs(profileId: string, chatKey: string, messages: readonly UserMessage[]): Promise<UserInput[]> {
    let folder: Promise<string | undefined> | undefined
    const result: UserInput[] = []
    for (const message of messages) {
      for (const part of message.content) {
        if (part.type === "text") {
          result.push(textInput(part.text))
          continue
        }
        const mediaType = part.mediaType.split(";", 1)[0].toLowerCase()
        const name = safeFilename(part.filename, mediaType)
        const bytes = attachmentData(part.data)
        const isImage = /^image\/[a-z0-9.+-]+$/.test(mediaType) && mediaType !== "image/svg+xml"
        if (bytes instanceof URL) {
          if (bytes.username || bytes.password) throw new Error("Authenticated URLs are not supported as Codex attachments")
          result.push(isImage ? { type: "image", url: bytes.href } : textInput(`Attached file (${name}): ${bytes.href}`))
          continue
        }
        if (/^text\//.test(mediaType) && bytes.byteLength <= MAX_INLINE_TEXT * 4) {
          const text = new TextDecoder().decode(bytes)
          if (text.length <= MAX_INLINE_TEXT) {
            result.push(textInput(`Attached text (${name}):\n${text}`))
            continue
          }
        }
        try {
          folder ??= this.directory(profileId, chatKey, true)
          const path = await folder
          if (!path) throw new Error("Attachment folder is unavailable")
          const saved = await this.save(path, name, bytes)
          result.push(isImage ? { type: "localImage", path: saved } : textInput(`Attached file: ${formatFileReference(saved)}`))
        } catch (error) {
          if (!isImage) throw new Error(`Could not save attachment ${name}: ${(error as Error).message}`)
          result.push({ type: "image", url: `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}` })
        }
      }
    }
    return result
  }

  async remove(profileId: string, chatKey: string): Promise<void> {
    const directory = await this.directory(profileId, chatKey, false)
    if (directory) await rm(directory, { recursive: true, force: true })
  }
}
