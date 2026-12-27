import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { Kind } from '../core/config.ts'
import type { Reading } from '../core/engine.ts'

// Reads Codex's usage windows from its session log (the rollout JSONL that hooks get as transcript_path).
// OpenAI documents this format as unstable, so anything unrecognized is a problem the user is told about, never a guess.
// The entry used: the last {"type":"event_msg","payload":{"type":"token_count","rate_limits":{…}}} whose rate_limits
// is not null and whose limit_id is "codex", null or absent (other ids are separate per-model limits).

const TAIL = 256 * 1024

type Result = { readings: Reading[] } | { problem: string }
type Found = { rateLimits: Record<string, unknown> } | { problem: string }

export function readUsage(transcriptPath: string | null): Result {
  if (!transcriptPath) return { problem: 'Codex gave no transcript path, so there is no usage log to read.' }
  let fd: number
  try {
    fd = openSync(transcriptPath, 'r')
  } catch (e) {
    return { problem: `The usage log ${transcriptPath} could not be opened: ${(e as Error).message}` }
  }
  try {
    const size = fstatSync(fd).size
    // The last 256 KB holds the latest reading in a normal log; read it all only when it does not.
    let found = size > TAIL ? lastEntry(readFrom(fd, size - TAIL, size), true) : undefined
    if (!found) found = lastEntry(readFrom(fd, 0, size), false)
    if (!found) return { problem: `No usage reading (a token_count event with rate_limits) in ${transcriptPath} yet.` }
    if ('problem' in found) return { problem: `${found.problem} (in ${transcriptPath})` }
    return toReadings(found.rateLimits, transcriptPath)
  } catch (e) {
    return { problem: `The usage log ${transcriptPath} could not be read: ${(e as Error).message}` }
  } finally {
    closeSync(fd)
  }
}

function readFrom(fd: number, start: number, end: number): string {
  const buf = Buffer.alloc(end - start)
  let at = 0
  while (at < buf.length) {
    const n = readSync(fd, buf, at, buf.length - at, start + at)
    if (n === 0) break
    at += n
  }
  return buf.subarray(0, at).toString('utf8')
}

// Lines that do not parse (a half-written last line, the cut first line of a tail) are skipped.
function lastEntry(text: string, cutStart: boolean): Found | undefined {
  const lines = text.split('\n')
  if (cutStart) lines.shift()
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (!line.includes('"token_count"')) continue
    let e: unknown
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const entry = e as { type?: unknown; payload?: { type?: unknown; rate_limits?: unknown } } | null
    if (!entry || entry.type !== 'event_msg' || !entry.payload || entry.payload.type !== 'token_count') continue
    const rl = entry.payload.rate_limits
    if (rl === null || rl === undefined) continue
    if (typeof rl !== 'object' || Array.isArray(rl)) return { problem: `rate_limits is ${JSON.stringify(rl)}, not an object` }
    const id = (rl as Record<string, unknown>).limit_id
    // null is how the app-server types an unset id (string | null), so it counts as absent.
    if (id !== undefined && id !== null && id !== 'codex') continue
    return { rateLimits: rl as Record<string, unknown> }
  }
  return undefined
}

function toReadings(rl: Record<string, unknown>, path: string): Result {
  const readings: Reading[] = []
  for (const slot of ['primary', 'secondary'] as const) {
    const w = rl[slot]
    if (w === null || w === undefined) continue
    const bad = (what: string) => ({ problem: `Unrecognized usage window: rate_limits.${slot}.${what} (in ${path})` })
    if (typeof w !== 'object' || Array.isArray(w)) return bad(`is ${JSON.stringify(w)}`)
    const { window_minutes: minutes, used_percent: used, resets_at: resets } = w as Record<string, unknown>
    if (typeof used !== 'number' || !Number.isFinite(used)) return bad(`used_percent is ${JSON.stringify(used)}`)
    if (resets !== undefined && resets !== null && (typeof resets !== 'number' || !Number.isFinite(resets))) return bad(`resets_at is ${JSON.stringify(resets)}`)
    let kind: Kind
    let label: string
    if (minutes === 300) {
      kind = 'five_hour'
      label = '5-hour'
    } else if (typeof minutes === 'number' && minutes >= 1440) {
      kind = 'seven_day'
      label = `${Math.round(minutes / 1440)}-day`
    } else {
      return bad(`window_minutes ${JSON.stringify(minutes)} is neither 300 (5 hours) nor a day or longer`)
    }
    if (readings.some(r => r.kind === kind)) return bad(`window_minutes ${minutes} gives a ${label} window twice`)
    readings.push({ kind, percentUsed: used, resetsAt: typeof resets === 'number' ? new Date(resets * 1000).toISOString() : undefined, label })
  }
  if (!readings.length) return { problem: `The latest usage reading has no usage window (primary and secondary are empty) (in ${path})` }
  return { readings }
}
