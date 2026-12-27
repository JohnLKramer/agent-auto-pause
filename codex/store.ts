import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newState } from '../core/engine.ts'
import type { State } from '../core/engine.ts'

// Codex runs one fresh process per hook event, several at once, so each session's state lives in a file
// under the plugin data folder, read and written under a lock.

// What the Codex adapter records beyond the engine state: the last user prompts, the paths patched, the
// update_plan items, and which one-time messages (e.g. "no usage data") the user has already been told.
export type Extra = { userTexts: string[]; editedPaths: string[]; todos: { content?: unknown; status?: unknown }[]; told: string[] }

const RETRY_MS = 20
// Codex kills a hook after 30 s (hooks.json timeout): give up well before, so the hook can still answer.
export const LOCK_WAIT_MS = 22_000
// Older than any live holder can be, since Codex has killed it by then: left by a process that died.
export const STALE_MS = 60_000

// The lock stayed held for the whole wait. PreToolUse catches this to decide from the saved file instead.
export class LockTimeout extends Error {}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const owner = (lock: string) => {
  try { return readFileSync(join(lock, 'owner'), 'utf8') } catch { return undefined }
}
const ageOf = (p: string) => {
  try { return Date.now() - statSync(p).mtimeMs } catch { return 0 } // gone: not stale
}

// Removes a dead lock; true when this call removed it. Removers take turns under `<lock>.clear` and look at the lock's age again under it.
// While a remover holds that, the lock can change only by its holder releasing it, and a lock older than STALE_MS
// has no live holder. So a lock cleared and retaken by a live hook since this process looked is young and stays.
// The clear lock is held for a few synchronous calls only. One older than STALE_MS means a remover died there,
// and no process can tell safely what it left, so that throws for the user to delete it.
function clearDead(lock: string): boolean {
  const clear = `${lock}.clear`
  try {
    mkdirSync(clear)
  } catch (e) {
    if ((e as { code?: unknown }).code !== 'EEXIST') throw new Error(`auto-pause could not create ${clear}: ${(e as Error).message}`)
    if (ageOf(clear) > STALE_MS) throw new Error(`auto-pause found ${clear}, left by a hook that died while removing a dead lock; delete it to go on`)
    return false // another process is removing it now
  }
  try {
    if (ageOf(lock) <= STALE_MS) return false
    rmSync(lock, { recursive: true, force: true })
    return true
  } finally {
    rmSync(clear, { recursive: true, force: true })
  }
}

// `beforeClear` is for tests: it runs after a lock looked dead and before clearDead, where other hooks can act.
export type LockOptions = { waitMs?: number; beforeClear?: () => void }

// Runs fn while holding `<file>.lock`, a folder: mkdir either creates it or fails, never both, across processes.
// The holder writes a token into it and on release removes the lock only if the token is still its own.
// A lock older than STALE_MS is removed by clearDead.
export async function withLock<T>(file: string, fn: () => Promise<T>, { waitMs = LOCK_WAIT_MS, beforeClear }: LockOptions = {}): Promise<T> {
  const lock = `${file}.lock`
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`
  mkdirSync(dirname(file), { recursive: true })
  const start = Date.now()
  for (;;) {
    let made = false
    try {
      mkdirSync(lock)
      made = true
      writeFileSync(join(lock, 'owner'), token)
      break
    } catch (e) {
      if (made) {
        rmSync(lock, { recursive: true, force: true })
        throw new Error(`auto-pause could not write its token into the lock ${lock}: ${(e as Error).message}`)
      }
      if ((e as { code?: unknown }).code !== 'EEXIST') throw new Error(`auto-pause could not create the lock ${lock}: ${(e as Error).message}`)
    }
    if (ageOf(lock) > STALE_MS) {
      beforeClear?.()
      // Removed: try mkdir at once. Not removed (another remover is at it): wait like any held lock.
      if (clearDead(lock)) continue
    }
    if (Date.now() - start >= waitMs) throw new LockTimeout(`auto-pause could not get the lock ${lock} within ${waitMs / 1000} s; another auto-pause hook holds it`)
    await sleep(RETRY_MS)
  }
  try {
    return await fn()
  } finally {
    // Removed as dead (this process outlived STALE_MS): the lock is now another holder's.
    if (owner(lock) === token) rmSync(lock, { recursive: true, force: true })
  }
}

// Write a whole file at once: a reader sees the old text or the new, never half.
export function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

// Reads a JSON file written by writeAtomic; undefined when it does not exist. Anything else that fails throws naming the file.
export function readJson(file: string): unknown {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as { code?: unknown }).code === 'ENOENT') return undefined
    throw new Error(`auto-pause could not read ${file}: ${(e as Error).message}`)
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`auto-pause file ${file} is not valid JSON (${(e as Error).message}); delete it to start over`)
  }
}

export function stateFile(dataDir: string, sessionId: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) throw new Error(`auto-pause got a session id that is not a plain name: ${JSON.stringify(sessionId)}`)
  return join(dataDir, 'sessions', `${sessionId}.json`)
}

const PHASES = ['normal', 'warned', 'pausing', 'gated', 'paused']
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isList = (v: unknown, item: (x: unknown) => boolean = () => true) => Array.isArray(v) && v.every(item)
const isStr = (x: unknown) => typeof x === 'string'

// The saved shape must match before the engine sees it: a damaged file must not turn arithmetic into string joins.
function check(file: string, saved: unknown): { state: State; extra: Extra } {
  const bad = (what: string) => new Error(`auto-pause state file ${file} is damaged: ${what}; delete it to start this session over`)
  if (!isObj(saved)) throw bad('not a JSON object')
  const { state: s, extra: x } = saved
  if (!isObj(s)) throw bad('no state object')
  if (!PHASES.includes(s.phase as string)) throw bad(`phase is ${JSON.stringify(s.phase)}`)
  if (typeof s.hasData !== 'boolean') throw bad('hasData is not true or false')
  if (!isList(s.checked, isStr)) throw bad('checked is not a list of paths')
  if (!isObj(s.windows)) throw bad('windows is not an object')
  for (const [k, w] of Object.entries(s.windows)) {
    if (k !== 'five_hour' && k !== 'seven_day') throw bad(`unknown window ${JSON.stringify(k)}`)
    if (!isObj(w) || typeof w.key !== 'string' || typeof w.used !== 'number' || typeof w.label !== 'string' || !isList(w.fired, f => f === 'warn' || f === 'pause'))
      throw bad(`window ${k} is ${JSON.stringify(w)}`)
  }
  if (s.pause !== undefined && !isObj(s.pause)) throw bad('pause is not an object')
  if (!isObj(x)) throw bad('no extra object')
  for (const k of ['userTexts', 'editedPaths', 'told'] as const) if (!isList(x[k], isStr)) throw bad(`${k} is not a list of strings`)
  if (!isList(x.todos, isObj)) throw bad('todos is not a list of objects')
  return { state: s as State, extra: x as Extra }
}

const fresh = () => ({ state: newState(), extra: { userTexts: [], editedPaths: [], todos: [], told: [] } as Extra })

// The saved state, read without the lock (writeAtomic never leaves half a file); undefined when there is none yet.
// For deciding while another hook holds the lock; nothing read this way may be saved. A damaged file throws naming it.
export function readSaved(dataDir: string, sessionId: string): { state: State; extra: Extra } | undefined {
  const file = stateFile(dataDir, sessionId)
  const saved = readJson(file)
  return saved === undefined ? undefined : check(file, saved)
}

// Loads the session's state, runs fn, and saves what fn left, all under the session's lock.
// If fn throws, nothing is saved. A damaged file throws naming it, before fn runs. LockTimeout when the lock stays held for waitMs.
export async function withState<T>(dataDir: string, sessionId: string, fn: (state: State, extra: Extra) => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const file = stateFile(dataDir, sessionId)
  return withLock(file, async () => {
    const saved = readJson(file)
    const { state, extra } = saved === undefined ? fresh() : check(file, saved)
    const out = await fn(state, extra)
    writeAtomic(file, `${JSON.stringify({ state, extra })}\n`)
    return out
  }, { waitMs })
}
