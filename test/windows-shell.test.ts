import { describe, expect, test } from "bun:test"
import { codexWindowsShell, isStorePowerShell, sandboxShellPath, withSandboxShell } from "../src/windows-shell.js"

const APPS = "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps"
const STORE_PKG = `${APPS}\\Microsoft.PowerShell_8wekyb3d8bbwe`
const SYS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0"
const PF = "C:\\Program Files\\PowerShell\\7"
const files = (...paths: string[]) => {
  const set = new Set(paths.map((p) => p.toLowerCase()))
  return (path: string) => set.has(path.toLowerCase())
}

describe("windows sandbox shell", () => {
  test("recognizes Store PowerShell the way Codex does", () => {
    for (const path of [`${APPS}\\pwsh.exe`, `${APPS}\\powershell.exe`, `${STORE_PKG}\\pwsh.exe`,
      "C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.6.4.0_x64__8wekyb3d8bbwe\\pwsh.exe"]) {
      expect(isStorePowerShell(path)).toBe(true)
    }
    for (const path of [`${PF}\\pwsh.exe`, `${SYS}\\powershell.exe`, "C:\\portable\\NotWindowsApps\\pwsh.exe",
      "C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime_1.0_x64__x\\dependencies\\native\\powershell\\pwsh.exe"]) {
      expect(isStorePowerShell(path)).toBe(false)
    }
  })

  test("models Codex's order: pwsh on PATH, Program Files pwsh, powershell on PATH, System32", () => {
    expect(codexWindowsShell(`${SYS};${APPS}`, files(`${APPS}\\pwsh.exe`, `${SYS}\\powershell.exe`))).toBe(`${APPS}\\pwsh.exe`)
    expect(codexWindowsShell(SYS, files(`${PF}\\pwsh.exe`, `${SYS}\\powershell.exe`))).toBe(`${PF}\\pwsh.exe`)
    expect(codexWindowsShell(SYS, files(`${SYS}\\powershell.exe`))).toBe(`${SYS}\\powershell.exe`)
    expect(codexWindowsShell("", files())).toBeUndefined()
  })

  test("Store PowerShell only: leaves out its folders so Codex uses Windows PowerShell", () => {
    const path = `${STORE_PKG};C:\\tools;${SYS}\\;${APPS};C:\\Program Files\\Git\\cmd`
    const exists = files(`${STORE_PKG}\\pwsh.exe`, `${APPS}\\pwsh.exe`, `${APPS}\\winget.exe`, `${SYS}\\powershell.exe`)
    const next = sandboxShellPath(path, { platform: "win32", exists })
    expect(next).toBe(`C:\\tools;${SYS}\\;C:\\Program Files\\Git\\cmd`)
    expect(codexWindowsShell(next, exists)).toBe(`${SYS}\\powershell.exe`)
  })

  test("a regular PowerShell 7 goes first and keeps the rest of PATH", () => {
    const exists = files(`${APPS}\\pwsh.exe`, `${PF}\\pwsh.exe`, `${SYS}\\powershell.exe`)
    const next = sandboxShellPath(`${APPS};${SYS}`, { platform: "win32", exists })
    expect(next).toBe(`${PF};${APPS};${SYS}`)
    expect(codexWindowsShell(next, exists)).toBe(`${PF}\\pwsh.exe`)
    // One later on PATH (a portable or other-drive install) wins over Program Files.
    const portable = "D:\\apps\\pwsh"
    const exists2 = files(`${APPS}\\pwsh.exe`, `${portable}\\pwsh.exe`, `${PF}\\pwsh.exe`)
    expect(sandboxShellPath(`${APPS};${portable}`, { platform: "win32", exists: exists2 })).toBe(`${portable};${APPS};${portable}`)
    // ProgramFiles on another drive.
    const exists3 = files(`${APPS}\\pwsh.exe`, "E:\\Program Files\\PowerShell\\7\\pwsh.exe")
    expect(sandboxShellPath(APPS, { platform: "win32", exists: exists3, programFiles: "E:\\Program Files" })).toBe(`E:\\Program Files\\PowerShell\\7;${APPS}`)
  })

  test("a working pick, including the user's own PATH order, is left alone", () => {
    const exists = files(`${APPS}\\pwsh.exe`, `${PF}\\pwsh.exe`, `${SYS}\\powershell.exe`)
    expect(sandboxShellPath(`${PF};${APPS}`, { platform: "win32", exists })).toBeUndefined()
    expect(sandboxShellPath(SYS, { platform: "win32", exists: files(`${SYS}\\powershell.exe`) })).toBeUndefined()
    expect(sandboxShellPath("", { platform: "win32", exists })).toBeUndefined()
  })

  test("no change off Windows", () => {
    const env = { PATH: `/usr/bin:${APPS}` }
    expect(sandboxShellPath(APPS, { platform: "linux", exists: () => true })).toBeUndefined()
    expect(withSandboxShell(env, { platform: "darwin", exists: () => true })).toBe(env)
  })

  test("rewrites every letter case of the PATH key and nothing else", () => {
    const env = { Path: `${APPS};${SYS}`, path: `${APPS};${SYS}`, KEEP: "1" }
    const exists = files(`${APPS}\\pwsh.exe`, `${SYS}\\powershell.exe`)
    expect(withSandboxShell(env, { platform: "win32", exists })).toEqual({ Path: SYS, path: SYS, KEEP: "1" })
    expect(env.Path).toBe(`${APPS};${SYS}`)
    const fine = { PATH: SYS }
    expect(withSandboxShell(fine, { platform: "win32", exists })).toBe(fine)
  })
})
