import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SUBAGENT_STOP, applyReadings, expirePause, factsLine, gate, handoffRead, handoffWritten, isActive, isAbs, isFactsCall, isHandoffFile, limitHit, release, statusText, takeNotices, turnEnd } from '../core/engine.ts'
import type { Reading, Session, State, Wording } from '../core/engine.ts'
import { isSafeShell } from '../core/shell.ts'
import { canon, classify, patchPaths, patchTarget } from './calls.ts'
import { nodeIo } from './io.ts'
import { loadSettings } from './settings.ts'
import { LockTimeout, readSaved, withState } from './store.ts'
import type { Extra } from './store.ts'
import { readUsage } from './usage.ts'

// The Codex adapter for core/engine.ts: Codex runs this once per hook event with the event as JSON on stdin,
// and it prints exactly one JSON object. State lives in $PLUGIN_DATA, one file per session, changed under its lock.
// Any error prints a systemMessage and nothing else, so a bug here never blocks a tool.

type Event = Record<string, unknown>
type Out = Record<string, unknown>
type Env = Record<string, string | undefined>

const MAX_PROMPTS = 3
const MAX_PROMPT_CHARS = 20_000 // session facts keep 400; the rest would only slow every locked load
const MAX_EDITED = 200
// Codex's names in the engine's text. Codex reads with the shell and edits with apply_patch.
const WORDS: Wording = {
  agent: 'Codex',
  status: '`auto-pause status`',
  reads: '(cat or sed -n on files inside the project, read-only git without pipes or quotes, update_plan)',
  edit: 'apply_patch',
  noUsage: 'No usage data yet. It comes from the Codex session log after the first reply; if it never appears there (an API key, or a log format Codex changed), auto-pause stays inactive.',
}
// PreToolUse while another hook holds the state lock past the wait: the saved state says the session is locked.
const BUSY = 'AUTO-PAUSE: auto-pause is busy checking the handoff, so it cannot let this call through yet. Retry in a moment; while pausing only the handoff and a few reads run.'
const USAGE_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'])
// Typed by the user and answered by the hook; the model never sees them. Only a prompt can release, so the model cannot.
const STATUS = 'auto-pause status'
const RELEASE = 'auto-pause release'
// A model request that failed on the plan limit (PostModelRequest `error`): "usage limit", usage_limit_reached.
// Not a bare 429 or "rate limit": the event fires per attempt, retries included, and a 429 Codex retries is not the limit.
const LIMIT_ERROR = /usage[ _-]?limit/i
// Told with every gate denial: the model cannot release, so it can only pass this on.
const RELEASE_HINT = 'To unlock early, the user (only the user, not Codex) can type `auto-pause release` as a whole message.'

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown, what: string) => {
  if (typeof v !== 'string' || !v) throw new Error(`Codex sent no ${what} in the hook input`)
  return v
}

// Dev-only: pretend the 5-hour window has this many percent left. A value that is not a percent is a mistake to show.
function simulation(env: Env): number | undefined {
  const raw = env.AUTO_PAUSE_SIMULATE_PERCENT_LEFT
  if (raw === undefined || raw.trim() === '') return
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`AUTO_PAUSE_SIMULATE_PERCENT_LEFT "${raw}" is not a percent from 0 to 100`)
  return n
}

// Read before the state lock is taken: the log can be large, and parallel tool calls wait on the lock.
function usageNow(transcript: unknown, sim: number | undefined): { readings: Reading[]; problem?: string } {
  const u = readUsage(typeof transcript === 'string' ? transcript : null)
  if (sim === undefined) return 'problem' in u ? { readings: [], problem: u.problem } : u
  // No resetsAt: a stable window key, so the simulated window never looks like a reset.
  const others = 'readings' in u ? u.readings.filter(r => r.kind !== 'five_hour') : []
  return { readings: [...others, { kind: 'five_hour', percentUsed: 100 - sim, label: '5-hour' }] }
}

const context = (hookEventName: string, lines: string[]): Out =>
  lines.length ? { hookSpecificOutput: { hookEventName, additionalContext: lines.join('\n\n') } } : {}

async function postToolUse(s: Session, extra: Extra, ev: Event): Promise<string[]> {
  const input = isObj(ev.tool_input) ? ev.tool_input : {}
  const out: string[] = []
  if (ev.tool_name === 'apply_patch' && typeof input.command === 'string') {
    for (const p of patchPaths(input.command)) {
      const file = await patchTarget(s, p)
      const real = await canon(file)
      extra.editedPaths = [...extra.editedPaths.filter(f => f !== real), real].slice(-MAX_EDITED)
      if (isHandoffFile(s.cfg, file)) out.push(...(await handoffWritten(s, file)).context)
    }
  }
  // Codex does not substitute the handoff folder into the skill, so the line names it.
  if (ev.tool_name === 'Bash' && isFactsCall(input.command)) out.push(await factsLine(s, ` Handoff folder: ${s.cfg.dir}.`))
  if (ev.tool_name === 'update_plan') {
    const items = Array.isArray(input.plan) ? input.plan : Array.isArray(input.items) ? input.items : undefined
    if (items) extra.todos = items.filter(isObj).map(i => ({ content: i.step ?? i.content, status: i.status }))
  }
  return [...takeNotices(s), ...out]
}

// Handoff files a prompt names (a pasted resume prompt): each `<dir>/….md` that exists, as written.
// Paths may hold spaces (the project root), so each start of a word before the match is tried, longest first.
async function namedHandoffs(s: Session, text: string): Promise<string[]> {
  const esc = s.cfg.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const found: string[] = []
  for (const line of text.split('\n')) {
    for (const m of line.matchAll(new RegExp(`${esc}/[^\\s/\`'"]+\\.md(?![\\w-]|\\.\\w)`, 'g'))) {
      const end = m.index + m[0].length
      for (let i = 0; i <= m.index; i++) {
        if (i > 0 && !/[\s`'"(]/.test(line[i - 1]!)) continue
        const file = line.slice(i, end)
        if (!isHandoffFile(s.cfg, file) || (i < m.index && !isAbs(file))) continue
        if ((await s.io.stat(file, true))?.kind === 'file') {
          if (!found.includes(file)) found.push(file)
          break
        }
      }
    }
  }
  return found
}

// A typed command is answered here and blocked, so it never reaches the model and is not kept as a user prompt.
async function userPrompt(s: Session, extra: Extra, prompt: unknown, sim: number | undefined): Promise<Out> {
  if (typeof prompt !== 'string') return context('UserPromptSubmit', takeNotices(s))
  const typed = prompt.trim().toLowerCase()
  if (typed === STATUS) return { decision: 'block', reason: await statusText(s, { state: sim !== undefined ? ` (simulated ${sim}% left)` : '' }) }
  if (typed === RELEASE) {
    const released = await release(s)
    return { decision: 'block', reason: released ? 'Gate released by you (logged as an override). Codex can use every tool again this window.' : 'Nothing to release.' }
  }
  extra.userTexts = [...extra.userTexts, prompt.slice(0, MAX_PROMPT_CHARS)].slice(-MAX_PROMPTS)
  const checks: string[] = []
  for (const file of await namedHandoffs(s, prompt)) {
    const check = await handoffRead(s, file)
    if (check) checks.push(check)
  }
  return context('UserPromptSubmit', [...takeNotices(s), ...checks])
}

// PreToolUse could not get the state lock (a handoff check or a facts-only write holds it). The saved file is
// whole (writeAtomic), so it decides: a locked session still denies all but the handoff and reads. Nothing is
// saved, so rescues are not counted. A damaged file throws (fails open) like any other hook error.
async function busyPreToolUse(ev: Event, e: LockTimeout, saved: ReturnType<typeof readSaved>, session: (state: State, extra: Extra) => Session): Promise<Out> {
  if (!saved || !isActive(saved.state)) return { systemMessage: `auto-pause error: ${e.message}` }
  const call = await classify(ev.tool_name, ev.tool_input, session(saved.state, saved.extra))
  if (call !== 'other' && call !== 'agent') return { systemMessage: `auto-pause error: ${e.message}` }
  return { systemMessage: `auto-pause error: ${e.message}`, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: BUSY } }
}

async function handle(ev: Event, env: Env): Promise<Out> {
  const name = text(ev.hook_event_name, 'hook_event_name')
  const id = text(ev.session_id, 'session_id')
  const cwd = text(ev.cwd, 'cwd')
  const dataDir = env.PLUGIN_DATA
  if (!dataDir) throw new Error('PLUGIN_DATA is not set, so there is nowhere to keep session state')
  const cfg = loadSettings(env.CODEX_HOME || join(homedir(), '.codex'))
  const sim = simulation(env)
  const usage = USAGE_EVENTS.has(name) ? usageNow(ev.transcript_path, sim) : undefined
  const notices: string[] = []
  // Codex ids are UUIDv7, timestamp first: their first characters would match across parallel sessions.
  const sessionTag = randomBytes(3).toString('hex')
  const session = (state: State, extra: Extra): Session => ({
    io: nodeIo(cwd, dataDir, notices), cfg, state, id, cwd, simulated: sim !== undefined, words: WORDS, sessionTag,
    facts: async () => ({ userTexts: [...extra.userTexts], editedPaths: [...extra.editedPaths], todos: [...extra.todos] }),
  })
  const out = await withState(dataDir, id, async (state, extra): Promise<Out> => {
    const s = session(state, extra)
    if (usage?.readings.length) await applyReadings(s, usage.readings)
    switch (name) {
      case 'SessionStart':
        // Silence at start means Codex has not trusted the hooks.
        return {
          systemMessage: ['auto-pause active.', ...cfg.notes].join(' '),
          hookSpecificOutput: { hookEventName: name, additionalContext: `auto-pause is on: near the usage limit it pauses the session and asks for a handoff in ${cfg.dir}/ at the project root. A file there named in a prompt is a handoff to resume from.` },
        }
      case 'UserPromptSubmit':
        return userPrompt(s, extra, ev.prompt, sim)
      case 'SubagentStart':
        // A subagent cannot be stopped from here; it is told to hand back at once.
        await expirePause(s)
        return isActive(state) ? context(name, [SUBAGENT_STOP]) : {}
      case 'PostModelRequest':
        // limitHit acts only on a window already at or below the warn level, so a 429 at low usage writes nothing.
        if (ev.status === 'failed' && typeof ev.error === 'string' && LIMIT_ERROR.test(ev.error)) await limitHit(s)
        return {}
      case 'PreToolUse': {
        await expirePause(s)
        if (!isActive(state)) return {} // the gate lets everything through; skip classifying
        const call = await classify(ev.tool_name, ev.tool_input, s)
        const deny = gate(s, call)
        if (deny === undefined) return {}
        return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: call === 'agent' ? deny : `${deny}\n${RELEASE_HINT}` } }
      }
      case 'PermissionRequest': {
        // Only the handoff and read-only git skip the prompt, as in Claude: never through a folder that leads
        // outside the project, and no git in a repo whose config makes git run a program.
        const { pause } = state
        if (!isActive(state) || !pause || pause.outside) return {}
        const call = await classify(ev.tool_name, ev.tool_input, s)
        const command = isObj(ev.tool_input) ? ev.tool_input.command : undefined
        const git = ev.tool_name === 'Bash' && call === 'rescue' && !pause.gitRisk && typeof command === 'string' && isSafeShell(command.trim(), pause.root)
        return call === 'handoff' || git ? { hookSpecificOutput: { hookEventName: name, decision: { behavior: 'allow' } } } : {}
      }
      case 'PostToolUse':
        return context(name, await postToolUse(s, extra, ev))
      case 'Stop': {
        const block = await turnEnd(s)
        const r: Out = block === undefined ? {} : { decision: 'block', reason: block }
        // Told once per session: a log without usage stays that way (an API key, or a format Codex changed).
        const why = usage?.problem ?? (state.hasData ? undefined : 'every usage window in the log has already reset.')
        if (why && !extra.told.includes('no-usage')) {
          extra.told.push('no-usage')
          r.systemMessage = `auto-pause is inactive: no usage reading after a full turn, so it cannot pause before the limit. ${why}`
        }
        return r
      }
      default:
        return {}
    }
  }).catch(async (e: unknown) => {
    if (name !== 'PreToolUse' || !(e instanceof LockTimeout)) throw e
    return busyPreToolUse(ev, e, readSaved(dataDir, id), session)
  })
  // notify() messages (a facts-only handoff written, or why not) go to the user.
  if (notices.length) out.systemMessage = [out.systemMessage, ...notices].filter(Boolean).join('\n')
  return out
}

let out: Out
try {
  const ev: unknown = JSON.parse(readFileSync(0, 'utf8'))
  if (!isObj(ev)) throw new Error('the hook input is not a JSON object')
  out = await handle(ev, process.env)
} catch (e) {
  out = { systemMessage: `auto-pause error: ${e instanceof Error ? e.message : String(e)}` }
}
process.stdout.write(`${JSON.stringify(out)}\n`)
