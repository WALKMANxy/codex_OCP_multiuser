/** Rate-limit text shared by the GUI (pill hover, popover, /codex-usage). Pure, so it is testable without Solid. */
import type { UsageSummary as Usage, UsageWindow } from "./usage.js"

export type { Usage, UsageWindow }

export function windowLabel(w: UsageWindow | null, fallback: string): string {
  const minutes = w?.windowMinutes
  if (!minutes) return fallback
  if (minutes % 10080 === 0) return minutes === 10080 ? "Weekly" : `${minutes / 10080} weeks`
  if (minutes % 1440 === 0) return `${minutes / 1440} d`
  if (minutes % 60 === 0) return `${minutes / 60} h`
  return `${minutes} min`
}

export function resetText(resetsAt: number | null, now = Date.now()): string {
  if (!resetsAt) return ""
  const ms = resetsAt * 1000 - now
  if (ms <= 0) return "resets now"
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `resets in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `resets in ${hours} h ${minutes % 60} min`
  return `resets ${weekdayClock(new Date(resetsAt * 1000))}`
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

/**
 * "Sun 01:56" in local time. Built by hand: OpenCode's GUI sandbox answers `toLocaleString`
 * with an ISO string, so the locale methods can't be used there.
 */
export function weekdayClock(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${WEEKDAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function usageLines(u: Usage, now = Date.now()): string[] {
  const lines: string[] = []
  for (const [w, fallback] of [[u.primary, "5 h"], [u.secondary, "Weekly"]] as const) {
    if (!w) continue
    const reset = resetText(w.resetsAt, now)
    lines.push(`${windowLabel(w, fallback)}: ${Math.round(w.usedPercent)}% used${reset ? `, ${reset}` : ""}`)
  }
  if (u.credits && (u.credits.hasCredits || u.credits.unlimited)) lines.push(`Credits: ${u.credits.unlimited ? "unlimited" : u.credits.balance ?? "available"}`)
  if (u.resetCredits > 0) lines.push(`Free resets available: ${u.resetCredits} (never used automatically)`)
  return lines
}
