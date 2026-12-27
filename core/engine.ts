import type { Config, Kind } from './config.ts'
import { sessionFacts } from './facts.ts'
import type { RawFacts } from './facts.ts'
import { FACTS, dirtyPaths, readSnap, resumePrompt, round, snapLine, usage, validate } from './handoff.ts'
import type { Io } from './io.ts'
import { inside, prepare, resumeCheck, snapshot, taken } from './repo.ts'

// Watches the 5-hour and 7-day usage windows, warns, then pauses the session at a
// safe point: a notice on a tool result, a short grace, then a gate on non-handoff
// tools, one Stop block, and validation of the handoff when the agent writes it.
// Every piece of session state lives in `State`, so an adapter can keep it in memory or load it per event.

export type Phase = 'normal' | 'warned' | 'pausing' | 'gated' | 'paused'
export type Outcome = 'verified' | 'fallback' | 'released' | 'reset'
type Calibration = { usedAtNotice: number; usedAtDone: number; outcome?: Outcome }
export type Pause = { kind: Kind; usedAtNotice: number; calls: number; root: string; path: string; prompt: string; notice: string; stopBlocked: boolean; head?: string; fixes?: number; rescues?: number; outside?: boolean; gitRisk?: boolean }
export type Reading = { kind: Kind; percentUsed: number; resetsAt?: string; label: string }
export type State = {
  phase: Phase
  owner?: Kind // the window behind the current warn or pause
  pending?: string
  pause?: Pause
  hasData: boolean
  windows: Partial<Record<Kind, { key: string; used: number; resetsAt?: string; label: string; fired: ('warn' | 'pause')[] }>>
  // Handoffs already compared (or written) in this session: one check per file, and none after this session's own edits began to show.
  checked: string[]
}
export const newState = (): State => ({ phase: 'normal', hasData: false, windows: {}, checked: [] })
// `simulated`: readings are dev-simulated, so outcomes stay out of the calibration.
// `onHandoff`: called when a pause ends with its handoff on disk (the Claude adapter's context ask counts as answered).
// `words`: what the adapter's agent, tools and commands are called in text the user or the model reads.
// sessionTag: the short id in a new handoff's name, so sessions pausing in the same minute differ. Without it, the
// first 6 letters and digits of id (Claude's ids are random from the start).
export type Session = { io: Io; cfg: Config; state: State; id: string; cwd: string; facts(): Promise<RawFacts>; simulated: boolean; words: Wording; sessionTag?: string; onHandoff?: () => void }
export type Wording = {
  agent: string // who writes the handoff: 'Claude'
  status: string // how the user asks for the status: '/auto-pause-status'
  reads: string // the reads the gate allows, in parentheses
  edit: string // the tool that changes a file
  noUsage: string // the status line while no usage reading has arrived, saying where it comes from
}

const MAX_RESCUES = 10 // reads and git while gated: enough for an accurate handoff, not a way to keep working
const MAX_FIXES = 3

export const isActive = (state: State) => state.phase === 'pausing' || state.phase === 'gated'
export const isAbs = (p: string) => /^(?:[A-Za-z]:)?[\\/]/.test(p)
export const isHandoffFile = (cfg: Config, p: unknown) =>
  typeof p === 'string' && p.endsWith('.md') && !p.split('/').includes('..') &&
  (p.includes(`/${cfg.dir}/`) || p.startsWith(`${cfg.dir}/`))
// While pausing only the exact path the resume prompt names counts: another file there would
// leave the prompt pointing at a file that does not exist.
export const isPauseFile = (s: Pick<Session, 'cfg' | 'state'>, p: unknown) => isHandoffFile(s.cfg, p) && (!s.state.pause || p === s.state.pause.path)
// What a subagent is told at the boundary while the session is pausing.
export const SUBAGENT_STOP = 'AUTO-PAUSE: the session is pausing for the usage limit. Stop and return to the parent now with: what you finished, what is in progress (file:line), and what is left.'

const addChecked = (state: State, abs: string) => { if (!state.checked.includes(abs)) state.checked.push(abs) }
const fire = (fired: ('warn' | 'pause')[], f: 'warn' | 'pause') => { if (!fired.includes(f)) fired.push(f) }

export async function applyReadings(s: Session, readings: Reading[]) {
  const { state, cfg } = s
  const now = await s.io.now()
  // A window whose reset time has passed is a stale reading, not current usage.
  const limits = readings.filter(r => !(r.resetsAt && Date.parse(r.resetsAt) <= now))
  if (!limits.length) return
  state.hasData = true
  for (const r of limits) {
    const key = `${r.kind}@${r.resetsAt ?? ''}`
    let w = state.windows[r.kind]
    if (!w || w.key !== key) {
      // A new window (first reading or a reset): thresholds fire again.
      if (w && state.owner === r.kind) {
        if (state.pause && isActive(state)) await logOutcome(s, 'reset')
        state.phase = 'normal'; state.owner = undefined; state.pause = undefined; state.pending = undefined
      }
      w = { key, used: r.percentUsed, resetsAt: r.resetsAt, label: r.label, fired: [] }
      state.windows[r.kind] = w
    }
    w.used = r.percentUsed
    const left = 100 - r.percentUsed
    // A threshold counts as fired only when it acted, so one held back by the
    // other window's pause still fires once that window resets.
    if (left <= cfg.pause[r.kind] && !w.fired.includes('pause')) {
      if (state.phase === 'normal' || state.phase === 'warned') {
        fire(w.fired, 'pause'); fire(w.fired, 'warn')
        state.owner = r.kind
        await startPause(s, r.kind, w)
      }
    } else if (left <= cfg.warn[r.kind] && !w.fired.includes('warn')) {
      if (state.phase === 'normal') {
        fire(w.fired, 'warn')
        state.owner = r.kind
        state.phase = 'warned'
        state.pending = `${state.pending ? `${state.pending}\n\n` : ''}AUTO-PAUSE: warning. ${usage(w.label, w.used, w.resetsAt)}\nPrefer finishing the current step over starting new work, and keep your task list current. A pause notice follows at ${cfg.pause[r.kind]}% left.`
      }
    }
  }
  const p = state.pause
  if (state.phase === 'pausing' && p && (state.windows[p.kind]?.used ?? 0) >= p.usedAtNotice + cfg.gatePoints) state.phase = 'gated'
}

type Window = NonNullable<State['windows'][Kind]>

async function startPause(s: Session, kind: Kind, w: Window) {
  const { cfg, state } = s
  const { used, resetsAt } = w
  const { root, path, repo, head, gitRisk, outside, prompt } = await prepare(s, 'auto-pause')
  const notice = [
    `AUTO-PAUSE: pause threshold reached. ${usage(w.label, used, resetsAt)} (This comes from the auto-pause plugin the user installed to save work before the usage limit.)`,
    `Do not start new work. Finish or revert the step in progress (at most ${cfg.gateCalls} more tool calls), then use the writing-handoffs skill and write exactly the handoff path below, in under ${cfg.words} words.`,
    `Handoff path: ${path}`,
    `Repo state: ${repo}`,
    'Resume prompt (put it verbatim at the top of the handoff, and end your turn with it in a code block):',
    prompt,
  ].join('\n')
  state.phase = 'pausing'
  state.pause = { kind, usedAtNotice: used, calls: 0, root, path, prompt, notice, stopBlocked: false, head, fixes: 0, rescues: 0, outside, gitRisk }
  state.pending = notice
}

// The window the pause came from has reset: no reading may arrive to say so, so end the pause here.
export async function expirePause(s: Session) {
  const { state } = s
  const pw = state.pause && state.windows[state.pause.kind]
  if (isActive(state) && pw?.resetsAt && Date.parse(pw.resetsAt) <= (await s.io.now())) {
    await logOutcome(s, 'reset')
    state.phase = 'normal'; state.owner = undefined; state.pause = undefined; state.pending = undefined
  }
}

// The deny reason for a main-thread tool call, or undefined to let it run. Counts the grace calls and the rescues.
export function gate(s: Session, call: 'handoff' | 'agent' | 'rescue' | 'other'): string | undefined {
  const { state, cfg } = s
  if (!isActive(state)) return
  if (call === 'agent') return 'AUTO-PAUSE: no new subagents while pausing. Write the handoff instead.'
  if (call === 'handoff') return
  const pause = state.pause!
  if (state.phase === 'pausing' && pause.calls >= cfg.gateCalls) state.phase = 'gated'
  if (state.phase === 'gated' && (call !== 'rescue' || (pause.rescues = (pause.rescues ?? 0) + 1) > MAX_RESCUES)) {
    // The notice already names the plugin, the skill and the path.
    return `AUTO-PAUSE gate: only the handoff is allowed now, plus a few reads ${s.words.reads}.\n${pause.notice}`
  }
  pause.calls++
}

// facts.sh can read only git and the clock, so after a shell call runs it the adapter adds usage and the budget.
export const isFactsCall = (command: unknown) => typeof command === 'string' && command.includes('writing-handoffs/scripts/facts.sh')
export async function factsLine(s: Session, more = ''): Promise<string> {
  const now = await s.io.now()
  const live = Object.values(s.state.windows).filter(w => !w.resetsAt || Date.parse(w.resetsAt) > now).map(w => usage(w.label, w.used, w.resetsAt))
  return `auto-pause: ${live.join(' ') || 'usage unknown (no current reading).'} Word budget: ${s.cfg.words}.${more}`
}

// The warn or pause notice waiting for the next tool result, taken once.
export function takeNotices(s: Session): string[] {
  const { pending } = s.state
  if (!pending) return []
  s.state.pending = undefined
  return [pending]
}

// A file tool wrote `file`: check it if it is a handoff. `passed` is its absolute path when the check passed.
export async function handoffWritten(s: Session, file: string): Promise<{ context: string[]; passed?: string }> {
  const { state, cfg, io } = s
  if (!isHandoffFile(cfg, file)) return { context: [] }
  const active = isActive(state)
  if (active && file !== state.pause!.path) return { context: [`AUTO-PAUSE: the resume prompt names ${state.pause!.path}. Write the handoff to exactly that path.`] }
  const text = await io.read(file)
  // The notice's prompt, message and HEAD belong to a pause in progress only; a later handoff gets its own.
  const p = active ? state.pause : undefined
  const root = p?.root ?? (await io.git(['rev-parse', '--show-toplevel']))
  const abs = isAbs(file) ? file : `${s.cwd}/${file}`
  const want = p?.prompt ?? resumePrompt(root || s.cwd, abs, !!root)
  const problems = text === undefined ? [] : validate(text, want, cfg, (p ? p.head : root) ? await io.git(['rev-parse', '--short', 'HEAD']) : '', root ? dirtyPaths(await io.git(['-c', 'core.quotePath=false', 'status', '--porcelain']), cfg.dir) : [], p, root)
  if (text !== undefined && !(await inside(io, abs, root || s.cwd))) {
    return { context: [`AUTO-PAUSE: ${file} leads outside the project, so it was not checked or extended. Write handoffs to a regular file in ${root || s.cwd}/${cfg.dir}.`] }
  } else if (text !== undefined && !problems.length) {
    await appendFacts(s, file, text, root || s.cwd)
    if (active) await finishPause(s)
    addChecked(state, abs)
    return { context: [`AUTO-PAUSE: handoff OK. End your turn now with the handoff path${active ? `, when usage resets` : ''}, the "Next session" line, and the resume prompt verbatim in a \`\`\`text block.`], passed: abs }
  } else if (problems.length && active && (state.pause!.fixes = (state.pause!.fixes ?? 0) + 1) >= MAX_FIXES) {
    // Never lock a session on validation: after three tries the gate opens, logged as released.
    await finishPause(s, 'released')
    return { context: [`AUTO-PAUSE: the handoff still has problems (${problems.join(' ')}) The gate is open anyway. End your turn now with the handoff path, the "Next session" line, and the resume prompt in a \`\`\`text block.`] }
  } else if (problems.length) {
    return { context: [`AUTO-PAUSE: the handoff needs fixes. Make them all in one ${s.words.edit}:\n${problems.map(p => `- ${p}`).join('\n')}`] }
  }
  return { context: [] }
}

// A later session opening a handoff: compare its snapshot with the repo, so the "does git match" check does not rest on the model alone.
export async function handoffRead(s: Session, file: string): Promise<string | undefined> {
  const { state, cfg, io } = s
  if (isActive(state) || !isHandoffFile(cfg, file)) return
  const abs = isAbs(file) ? file : `${s.cwd}/${file}`
  const root = (await io.git(['rev-parse', '--show-toplevel'])) || s.cwd
  const was = state.checked.includes(abs) || !(await inside(io, abs, root)) ? undefined : readSnap((await io.read(abs)) ?? '')
  addChecked(state, abs)
  if (was) return resumeCheck(io, cfg.dir, was, abs, root)
}

// If the agent ends the turn before the handoff, send it back once (the block reason).
// A second end without a valid handoff gets the facts-only one, so the turn can always end.
export async function turnEnd(s: Session): Promise<string | undefined> {
  const { state } = s
  const pause = state.pause
  if (!isActive(state) || !pause) return
  if (pause.stopBlocked) {
    await writeFallback(s, `${s.words.agent} ended its turn twice without a valid handoff.`).catch(() => {})
    return
  }
  pause.stopBlocked = true
  state.pending = undefined
  return `${pause.notice}\nWrite the handoff now; this turn cannot end before it is written.`
}

// The limit hit before a handoff was checked: start one if none was, and write the facts.
export async function limitHit(s: Session) {
  const { state, cfg } = s
  // Only a plan limit we have seen coming: a 429 at low usage or with no data is not one.
  const kind = state.owner ?? 'five_hour'
  const w = state.windows[kind]
  if (state.phase !== 'paused' && state.hasData && w && 100 - w.used <= cfg.warn[kind]) {
    state.owner = kind
    if (!state.pause) await startPause(s, kind, w).catch(() => {})
    await writeFallback(s, 'The usage limit was hit before the handoff was written.').catch(() => {})
  }
}

// The user opened the gate. False when there was nothing to release.
export async function release(s: Session): Promise<boolean> {
  if (!isActive(s.state)) return false
  await finishPause(s, 'released')
  return true
}

async function logOutcome(s: Session, outcome: Outcome) {
  const { pause } = s.state
  if (!pause || s.simulated) return // simulated readings would skew the calibration
  const entry: Calibration = {
    usedAtNotice: pause.usedAtNotice, usedAtDone: s.state.windows[pause.kind]?.used ?? pause.usedAtNotice, outcome,
  }
  const log = ((await s.io.get('calibration')) as Calibration[] | undefined) ?? []
  await s.io.set('calibration', [...log, entry].slice(-100))
}

async function finishPause(s: Session, outcome: Outcome = 'verified') {
  const { state, io } = s
  const pause = state.pause
  if (!pause) return
  state.phase = 'paused'
  state.pending = undefined
  // No file (a release before any handoff, a fallback that could not write) must not leave a prompt pointing at it.
  if (!(await io.exists(pause.path))) return logOutcome(s, outcome)
  // A usage handoff on disk answers an open context ask too: the session is ending either way.
  s.onHandoff?.()
  await io.set(`last:${pause.root}`, { path: pause.path, prompt: pause.prompt, at: new Date(await io.now()).toISOString(), outcome })
  await logOutcome(s, outcome)
}

async function appendFacts(s: Session, file: string, text: string, root: string) {
  const { asks, edited, todos } = sessionFacts(await s.facts(), s.cfg.dir, root)
  const snap = await snapshot(s.io, s.cfg.dir)
  if (!asks.length && !edited.length && !todos.length && !snap) return
  const lines = [FACTS]
  if (asks.length) lines.push(`Last user request${asks.length > 1 ? 's, oldest first' : ''} (verbatim, trimmed):`, ...asks.map(a => `- "${a}"`))
  if (edited.length) lines.push(`Files edited in the old session: ${edited.slice(0, 30).join(', ')}${edited.length > 30 ? `, +${edited.length - 30} more` : ''}`)
  if (todos.length) lines.push(`Todo list at the pause ([x] done, [>] in progress, [ ] not started): ${todos.join(' · ')}`)
  if (snap) lines.push(snapLine(snap))
  await s.io.write(file, `${text.split(FACTS)[0]!.trimEnd()}\n\n${lines.join('\n')}\n`)
}

// A facts-only handoff the mod writes itself when the agent could not write a checked one
// (MohammadMD1383's StopFailure snapshot). No model turn, so it works at the limit too.
async function writeFallback(s: Session, why: string) {
  const { state, cfg, io } = s
  const pause = state.pause
  if (!pause) return
  if (pause.outside) {
    // Never write through a folder that leads outside the project; end the pause so the session can stop.
    await finishPause(s, 'fallback')
    await io.notify(`The handoff folder ${cfg.dir} leads outside the project, so no facts-only handoff was written.`).catch(() => undefined)
    return
  }
  const { asks, edited, todos } = sessionFacts(await s.facts(), cfg.dir, pause.root)
  const ask = asks.at(-1)
  // The first todo still open, without its [x]/[>]/[ ] prefix.
  const first = todos.find(t => !t.startsWith('[x] '))?.replace(/^\[.\] /, '')
  const here = await io.stat(pause.path)
  const partial = here?.kind === 'file' && !here.isLink
  if (here) {
    // Anything at the path (file, link, other) stays untouched; the facts go beside it.
    const orig = pause.path
    let facts = orig.replace(/\.md$/, '-facts.md')
    for (let n = 2; await taken(io, facts); n++) facts = orig.replace(/\.md$/, `-facts-${n}.md`)
    pause.prompt = pause.prompt.replace(orig, facts)
    pause.path = facts
  }
  const branch = await io.git(['branch', '--show-current'])
  const status = (await io.git(['-c', 'core.quotePath=false', 'status', '--porcelain'])).split('\n').filter(Boolean)
  const snap = await snapshot(io, cfg.dir)
  const text = [
    '# Handoff: facts only (written by auto-pause)',
    '',
    `${why} This file holds only what the plugin could read without a model call.${partial ? ` A partial handoff from ${s.words.agent} sits beside it, without "-facts".` : ''}`,
    '',
    '```text', pause.prompt, '```',
    '',
    '## Goal', ask ? `Last user request (verbatim, first 400 characters): ${ask}` : 'Unknown: read the old session.',
    '',
    '## Status', ...(edited.length || todos.length
      ? [edited.length ? `Files edited in the old session: ${edited.slice(0, 30).join(', ')}` : '', todos.length ? `Todo list at the pause ([x] done, [>] in progress, [ ] not started): ${todos.join(' · ')}` : ''].filter(Boolean)
      : ['Unknown.']),
    '',
    '## Next steps', `1. Run \`git status\` and \`git diff\` to see the unfinished change, then confirm the plan with the user before editing.${first ? ` The first unfinished todo was: ${first}.` : ''}`,
    '',
    '## Repo state', pause.head ? `${branch || '(detached)'} · HEAD ${(await io.git(['rev-parse', '--short', 'HEAD'])) || pause.head}` : 'not a git repository', ...status.slice(0, 40).map(l => `- ${l}`),
    ...(snap ? ['', FACTS, snapLine(snap)] : []),
    '',
  ].join('\n')
  const wrote = await io.write(pause.path, text)
  if (wrote) addChecked(state, pause.path)
  await finishPause(s, 'fallback')
  // Toasts do not render in Desktop (Phase 0); a native notification does.
  await io.notify(wrote ? `Facts-only handoff written: ${pause.path}. ${s.words.status} shows the resume prompt.` : `Could not write the facts-only handoff to ${pause.path}. The tools are unblocked.`).catch(() => undefined)
}

// The status command. `more.state` follows the phase on the first line; `more.settings` go after the gate line.
export async function statusText(s: Session, more: { state?: string; settings?: string[] } = {}): Promise<string> {
  const { state, cfg, io } = s
  const { phase, pause } = state
  const root = pause?.root ?? ((await io.git(['rev-parse', '--show-toplevel'])) || s.cwd)
  const last = isActive(state) && pause
    ? { ...pause, at: 'pausing now, not written yet' }
    : ((await io.get(`last:${root}`)) as { path: string; prompt: string; at: string } | undefined)
  const log = ((await io.get('calibration')) as Calibration[] | undefined) ?? []
  const lines = [`State: ${phase}${more.state ?? ''}`]
  for (const w of Object.values(state.windows)) lines.push(`${usage(w.label, w.used, w.resetsAt)}`)
  if (!state.hasData) lines.push(s.words.noUsage)
  lines.push(`Thresholds: warn at ${cfg.warn.five_hour}% left, pause at ${cfg.pause.five_hour}% left (weekly ${cfg.warn.seven_day}/${cfg.pause.seven_day}).`)
  lines.push(`Gate after ${cfg.gateCalls} tool calls or ${cfg.gatePoints} points. Handoff folder ${cfg.dir}. Word budget ${cfg.words}.`)
  lines.push(...(more.settings ?? []), ...cfg.notes)
  if (last) lines.push('', `Latest handoff for ${root} (${last.at}): ${last.path}`, 'Resume prompt:', '```text', last.prompt, '```')
  else if (phase === 'normal') lines.push('', `Nothing to do yet. When usage reaches the pause point, ${s.words.agent} writes a handoff and this shows its resume prompt.`)
  if (log.length) {
    // Only checked handoffs measure what a handoff costs; the rest are counted as outcomes.
    const costs = log.filter(c => (c.outcome ?? 'verified') === 'verified').map(c => c.usedAtDone - c.usedAtNotice).sort((a, b) => a - b)
    const p95 = costs[Math.min(costs.length - 1, Math.ceil(costs.length * 0.95) - 1)]
    const count = (o: Outcome) => log.filter(c => (c.outcome ?? 'verified') === o).length
    lines.push('', `Calibration: ${log.length} pause(s): ${count('verified')} verified, ${count('fallback')} facts-only, ${count('released')} released, ${count('reset')} reset before a handoff.`)
    if (p95 !== undefined) lines.push(`Handoff cost p95 ${round(p95)} points. Suggested pause_at_percent_left: ${round(p95 + 2)}.`)
  }
  return lines.join('\n')
}
