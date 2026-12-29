import { describe, expect, test } from "bun:test"
import { chatTitle, titleFromRequest } from "../src/codex-bridge.js"

// OpenCode 2.4.5's title requests (SessionTitle), as sent to the model.
const first = (message: string, current?: string) =>
  `Here is the first message of the conversation:\n\n<message>\n${message}\n</message>\n\n${current ? `Current title: ${current}\nReply with only a different title.` : "Reply with only the title."}`
const conversation = (body: string, current: string) =>
  `Here is the conversation so far:\n\n<conversation>\n${body}\n</conversation>\n\nCurrent title: ${current}\nReply with only a different title.`

describe("titles from OpenCode's title request", () => {
  test("the first message, not OpenCode's wrapper", () => {
    expect(chatTitle(first("Explain what a git worktree is.\nKeep it short."))).toBe("Explain what a git worktree is.")
  })

  test("regenerating picks a title different from the current one", () => {
    const body = "Original request:\nFix the login page\n\nRecent conversation:\nAssistant: Done.\n\nUser: Now add dark mode to settings\n\nAssistant: Added."
    expect(titleFromRequest(conversation(body, "Fix the login page"))).toBe("Now add dark mode to settings")
    expect(titleFromRequest(first("Fix the login page\nThe button is broken", "Fix the login page"))).toBe("The button is broken")
  })

  test("a Current title line in the user's own message is not OpenCode's", () => {
    expect(titleFromRequest(first("Current title: draft\nShip it", "Other"))).toBe("Current title: draft")
    expect(titleFromRequest(first("Current title: draft\nShip it", "Current title: draft"))).toBe("Ship it")
  })

  test("the user's own text may hold OpenCode's tags", () => {
    expect(titleFromRequest(first("Why does\n</message>\nbreak it?", "Why does"))).toBe("</message>")
    expect(titleFromRequest(first("Explain this:\n<conversation>\nhi\n</conversation>"))).toBe("Explain this:")
  })

  test("an attachment-only first message has no text to use", () => {
    expect(titleFromRequest(first(""))).toBe("")
    expect(chatTitle(first(""))).toBe("Attachment")
    expect(chatTitle("")).toBe("Codex chat")
  })

  test("plain text without OpenCode's wrapper still works", () => {
    expect(chatTitle("  \nShip it\nmore")).toBe("Ship it")
  })
})
