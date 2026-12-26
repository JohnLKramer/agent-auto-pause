import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newState } from '../core/engine.ts'
import type { State } from '../core/engine.ts'

// Codex runs one fresh process per hook event, several at once, so each session's state lives in a file
// under the plugin data folder, read and written under a lock.

// What the Codex adapter records beyond the engine state: the last user prompts, the paths patched, the
// update_plan items, and which one-time messages (e.g. "no usage data") the user has already been told.
export type Extra = { userTexts: string[]; editedPaths: string[]; todos: { content?: unknown; status?: unknown }[]; told: string[] }

const RETRY_MS = 20
const GIVE_UP_MS = 5000
const STALE_MS = 30_000

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Runs fn while holding `<file>.lock`, a folder: mkdir either creates it or fails, never both, across processes.
// A lock older than 30 s was left by a process that died, and is removed.
export async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  mkdirSync(dirname(file), { recursive: true })
  const start = Date.now()
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (e) {
      if ((e as { code?: unknown }).code !== 'EEXIST') throw new Error(`auto-pause could not create the lock ${lock}: ${(e as Error).message}`)
    }
    const age = (() => {
      try { return Date.now() - statSync(lock).mtimeMs } catch { return 0 } // just released: retry at once
    })()
    if (age > STALE_MS) {
      try { rmdirSync(lock) } catch { /* another process removed or took it; the next mkdir decides */ }
      continue
    }
    if (Date.now() - start >= GIVE_UP_MS) throw new Error(`auto-pause could not get the lock ${lock} within ${GIVE_UP_MS / 1000} s; another auto-pause hook holds it`)
    await sleep(RETRY_MS)
  }
  try {
    return await fn()
  } finally {
    rmdirSync(lock)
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

// Loads the session's state, runs fn, and saves what fn left, all under the session's lock.
// If fn throws, nothing is saved. A damaged file throws naming it, before fn runs.
export async function withState<T>(dataDir: string, sessionId: string, fn: (state: State, extra: Extra) => Promise<T>): Promise<T> {
  const file = stateFile(dataDir, sessionId)
  return withLock(file, async () => {
    const saved = readJson(file)
    const { state, extra } = saved === undefined ? { state: newState(), extra: { userTexts: [], editedPaths: [], todos: [], told: [] } } : check(file, saved)
    const out = await fn(state, extra)
    writeAtomic(file, `${JSON.stringify({ state, extra })}\n`)
    return out
  })
}
