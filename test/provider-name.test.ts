import { expect, test } from "bun:test"
import { providerDisplayName } from "../src/registry.js"

test("the model picker shows the family in front of a profile name that doesn't say it", () => {
  // Two plugins' profiles named alike stay apart.
  expect(providerDisplayName("Codex", "work-masamune")).toBe("Codex · work-masamune")
  expect(providerDisplayName("Codex", "  personal-max ")).toBe("Codex · personal-max")
  // A name that already says the family is shown as it is.
  expect(providerDisplayName("Codex", "codex-default")).toBe("codex-default")
  expect(providerDisplayName("Codex", "Work Codex")).toBe("Work Codex")
  expect(providerDisplayName("Codex", "CODEX 2 (WSL)")).toBe("CODEX 2 (WSL)")
  expect(providerDisplayName("Codex", "")).toBe("Codex")
})
