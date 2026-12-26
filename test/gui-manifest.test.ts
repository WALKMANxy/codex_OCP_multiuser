// OpenCode 2.6 shows gui/plugin.toml's version in the plugin consent dialog: it must follow package.json.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

test("gui/plugin.toml version matches package.json", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
  const toml = readFileSync(join(root, "gui", "plugin.toml"), "utf8")
  expect(toml.match(/^version\s*=\s*"([^"]*)"/m)?.[1]).toBe(pkg.version)
})
