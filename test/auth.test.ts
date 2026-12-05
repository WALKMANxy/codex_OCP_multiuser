import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { AuthManager } from "../src/auth.js"
import { serverFixture } from "./server-fixture.js"

test("browser login verifies the account without plugin writes to a missing default home", async () => {
  const fixture = await serverFixture({ handlers: {
    "account/login/start": {
      result: { type: "chatgpt", loginId: "login", authUrl: "https://example.com/sign-in" },
      steps: [
        { notify: { method: "account/login/completed", params: { loginId: "other", success: false } } },
        { notify: { method: "account/login/completed", params: { loginId: "login", success: true } } },
      ],
    },
  } })
  const auth = new AuthManager(fixture.manager)
  try {
    const login = auth.login(fixture.profile, { type: "chatgpt" })
    expect(await login.ready).toEqual({ phase: "awaiting_browser", url: "https://example.com/sign-in" })
    expect(await login.done).toEqual({ phase: "succeeded" })
    expect((await auth.status(fixture.profile)).account?.type).toBe("chatgpt")
    await auth.logout(fixture.profile)
    const log = await fixture.log()
    expect(log.filter((message) => message.method === "account/read").map((message) => message.params)).toEqual([{ refreshToken: false }])
    expect(log.some((message) => message.method === "account/logout")).toBe(true)
    expect(await readdir(fixture.dir)).not.toContain(".codex")
  } finally {
    await auth.dispose()
    await fixture.dispose()
  }
})

test("device-code cancellation answers the exact app-server login id", async () => {
  const fixture = await serverFixture({ handlers: {
    "account/login/start": {
      result: { type: "chatgptDeviceCode", loginId: "device", verificationUrl: "https://example.com/device", userCode: "TEST-CODE" },
    },
  } })
  const auth = new AuthManager(fixture.manager)
  try {
    const login = auth.login(fixture.profile, { type: "chatgptDeviceCode" })
    expect(await login.ready).toMatchObject({ phase: "awaiting_browser", userCode: "TEST-CODE" })
    login.cancel()
    expect(await login.done).toEqual({ phase: "cancelled" })
    expect((await fixture.log()).find((message) => message.method === "account/login/cancel")?.params).toEqual({ loginId: "device" })
  } finally {
    await auth.dispose()
    await fixture.dispose()
  }
})
