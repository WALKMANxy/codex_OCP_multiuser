import { expect, test } from "bun:test"
import { PACKAGE_ID } from "../src/models.ts"

test("the provider package is a virtual aisdk ID, never an npm package OpenCode would try to install", () => {
  expect(PACKAGE_ID).toBe("aisdk:codex-multiuser")
})
