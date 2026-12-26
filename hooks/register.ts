import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'
import { config } from '../core/config.ts'
import type { Kind } from '../core/config.ts'
import { SUBAGENT_STOP, applyReadings, expirePause, gate, handoffRead, handoffWritten, isActive, isPauseFile, limitHit, newState, release, statusText, takeNotices, turnEnd } from '../core/engine.ts'
import type { Reading, Session, State, Wording } from '../core/engine.ts'
import type { RawFacts } from '../core/facts.ts'
import { resumePrompt, todoList, usage } from '../core/handoff.ts'
import type { Io } from '../core/io.ts'
import { prepare } from '../core/repo.ts'
import { isSafeShell } from '../core/shell.ts'

// The Claude Code adapter for core/engine.ts, which watches the 5-hour and 7-day usage windows, warns, then pauses
// the session at a safe point: a notice on a tool result, a short grace, then a gate on non-handoff
// tools, one Stop block, and validation of the handoff when Claude writes it.
// State is mirrored to $.store per session, so a plugin reload mid-pause keeps the gate.

type $ = EngineInterface

const LABEL: Record<Kind, string> = { five_hour: '5-hour', seven_day: '7-day' }
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'TodoWrite'])
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit'])
const AGENT_TOOLS = new Set(['Agent', 'Task'])
// Claude's names in the engine's text.
const WORDS: Wording = {
  agent: 'Claude',
  status: '/auto-pause-status',
  reads: '(Read, Grep, Glob, read-only git without pipes or quotes; use Read, not cat)',
  edit: 'Edit',
  noUsage: "No usage data yet. It arrives with Claude's first reply on a Pro or Max plan; API keys and Team or Enterprise seats never send it, so the plugin stays idle.",
}

let cfg = config({})

let state: State = newState()
let simulated: number | undefined
let simulateAfter: { calls: number; left: number } | undefined // dev-only: simulated reading lands mid-task
let saidNoData = false
let storeKey: string | undefined // `session:<id>`, set at session.start
// The context-size handoff: the fill it last asked at, the path it named, and whether a handoff has since passed.
// `queued`: the notice waits for the next tool call (kept apart from `pending`, which the usage pause owns and clears).
// `asks` counts notices; `blocked` is the ask the turn's end was last sent back for.
let ctx: { last?: number; path?: string; done?: boolean; notice?: string; asks?: number; blocked?: number; queued?: boolean } = {}
let ctxNow: number | undefined // the latest context fill reading, for /auto-pause-status

// Saved after every change so a /reload-plugins (Desktop reloads every open session) keeps a pause.
// The saved shape predates core/: windows as [kind, window] pairs with no label, fired as arrays.
let savedJson = ''
async function save($: $) {
  if (!storeKey) return
  const w = Object.entries(state.windows).map(([k, v]) => {
    const { label, ...rest } = v!
    return [k, { ...rest, fired: [...rest.fired] }]
  })
  const json = JSON.stringify({ phase: state.phase, owner: state.owner, pending: state.pending, pause: state.pause, hasData: state.hasData, windows: w, ctx })
  if (json === savedJson) return // most tool calls change nothing; keep store writes rare
  savedJson = json
  await $.store.set(storeKey, { ...JSON.parse(json), at: await $.clock.now() }).catch(() => {})
}

// A new session id (a /clear, or a fresh load) starts from nothing, then from what was saved for it.
function resetState() {
  state = newState(); ctx = {}
  saidNoData = false; simulated = undefined; simulateAfter = undefined
  savedJson = ''
}

async function restore($: $) {
  const s = (await $.store.get(storeKey!).catch(() => undefined)) as
    | { phase: State['phase']; owner?: Kind; pending?: string; pause?: State['pause']; hasData: boolean; windows: [Kind, { key: string; used: number; resetsAt?: string; fired: ('warn' | 'pause')[] }][]; ctx?: typeof ctx }
    | undefined
  if (!s) return
  state.phase = s.phase; state.owner = s.owner; state.pending = s.pending; state.pause = s.pause; state.hasData = s.hasData
  // A store value of the wrong shape (an older or damaged save) must not turn the arithmetic into string joins.
  const c = (s.ctx && typeof s.ctx === 'object' ? s.ctx : {}) as Record<string, unknown>
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const t = (v: unknown) => (typeof v === 'string' ? v : undefined)
  ctx = { last: n(c.last), path: t(c.path), done: c.done === true, notice: t(c.notice), asks: n(c.asks), blocked: n(c.blocked), queued: c.queued === true }
  for (const [k, v] of s.windows) state.windows[k] = { ...v, label: LABEL[k], fired: [...new Set(v.fired)] }
}

// Desktop hooks may run without PATH (agent-layer 0.2.0), so fall back to the system git.
// fsmonitor=false: a repo's core.fsmonitor would run a program on status.
async function git($: $, a: string[]) {
  for (const bin of ['git', '/usr/bin/git']) {
    const r = await $.process.run([bin, '-c', 'core.fsmonitor=false', ...a], { timeoutMs: 5000 }).catch(() => undefined)
    if (r) return r.exitCode === 0 ? r.stdout.trim() : ''
  }
  return ''
}

// The engine's view of the outside world, backed by $. Store reads and writes may reject, as $.store's do.
const io = ($: $): Io => ({
  git: args => git($, args),
  exists: p => $.fs.exists(p).catch(() => false),
  read: p => $.fs.read(p).catch(() => undefined),
  write: (p, text) => $.fs.write(p, text).then(() => true, () => false),
  stat: async (p, resolve) => {
    const r = await (resolve ? $.fs.stat(p, { resolve: true }) : $.fs.stat(p)).catch(() => undefined)
    return r && { kind: r.kind, isLink: r.isLink, realPath: r.realPath }
  },
  get: k => $.store.get(k),
  set: async (k, v) => { await $.store.set(k, v) },
  now: () => $.clock.now(),
  notify: async m => { await $.ui.notify(m, { title: 'auto-pause' }) },
})

// The user's messages, the files Claude's file tools touched, and its plan (TodoWrite or the desktop app's update_plan).
async function facts($: $): Promise<RawFacts> {
  const msgs = await $.session.messages().catch(() => [])
  const uses = msgs.flatMap(m => m.toolUses ?? [])
  return {
    userTexts: msgs.filter(m => m.role === 'user').map(m => m.text),
    editedPaths: uses.filter(u => FILE_TOOLS.has(u.tool)).map(u => String(u.input.file_path)),
    todos: todoList(uses),
  }
}

async function session($: $): Promise<Session> {
  return {
    io: io($), cfg, state, id: storeKey?.slice('session:'.length) ?? '', cwd: await $.session.cwd(), facts: () => facts($),
    simulated: simulated !== undefined, words: WORDS,
    // A usage handoff on disk answers an open context ask too: the session is ending either way.
    onHandoff: () => { if (ctx.last !== undefined) ctx.done = true },
  }
}

const isHandoffCall = (e: { tool: string; [k: string]: unknown }) =>
  e.tool === 'Skill'
    ? String(e.skill ?? '').endsWith('writing-handoffs')
    : (FILE_TOOLS.has(e.tool) || e.tool === 'Read') && isPauseFile({ cfg, state }, e.file_path)
// What the gate lets through besides the handoff: reads and read-only git, so the handoff can be accurate.
const isRescueCall = (e: { tool: string; [k: string]: unknown }) =>
  READ_TOOLS.has(String(e.tool)) || (e.tool === 'Bash' && isSafeShell(String(e.command ?? '').trim(), state.pause?.root))

async function onReading($: $, s: Session, rateLimits: readonly SessionRateLimit[]) {
  let readings: Reading[] = rateLimits.filter((r): r is SessionRateLimit & { kind: Kind } => r.kind === 'five_hour' || r.kind === 'seven_day')
    .map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt, label: LABEL[r.kind] }))
  if (simulated !== undefined) {
    // No resetsAt: a stable window key, so real readings never look like a reset.
    readings = [...readings.filter(r => r.kind !== 'five_hour'), { kind: 'five_hour', percentUsed: 100 - simulated, label: LABEL.five_hour }]
  }
  await applyReadings(s, readings)
  // Still no data after this reading: none came, or every window in it had already reset.
  if (!s.state.hasData && !saidNoData) {
    saidNoData = true
    $.ui.toast('auto-pause inactive: no usage data (API key, Team plan, or no response yet)')
  }
}

// Context fill is not a hard limit (the engine compacts), so this only asks: no gate, no auto-approval, and the
// next session is proposed for the user to start, never started for them.
async function onContext($: $, s: Session, c: { percent?: number; window?: number } | undefined) {
  const pct = c?.percent
  if (typeof pct !== 'number') return
  ctxNow = pct
  if (!cfg.ctxAt || ctx.done) return
  // Context fell (a compaction) with no handoff yet: measure the next ask from here, not from the old high.
  if (ctx.last !== undefined && pct < ctx.last && cfg.ctxStep > 0) ctx.last = pct
  if (pct < cfg.ctxAt) return
  if (isActive(state) || state.phase === 'paused') return // the usage pause owns the session
  const again = ctx.last !== undefined
  if (again && (cfg.ctxStep <= 0 || pct < ctx.last! + cfg.ctxStep)) return
  const p = await prepare(s, 'context')
  if (p.outside) {
    // Never name a path through a folder that leads outside the project.
    ctx.done = true
    $.ui.toast(`auto-pause: the handoff folder ${cfg.dir} leads outside the project, so no context handoff was asked for.`)
    return
  }
  // A repeat keeps the first path, so the resume prompt Claude may have copied stays right.
  const path = ctx.path ?? p.path
  const prompt = ctx.path ? resumePrompt(p.root, path, p.inGit) : p.prompt
  ctx.path = path
  ctx.last = pct
  const notice = [
    `AUTO-PAUSE: context handoff. Context is ${pct}% full${c?.window ? ` (${Math.round(c.window / 1000)}k-token window)` : ''}; the user set a handoff at ${cfg.ctxAt}%.${again ? ' The handoff asked for earlier has not been written yet. Do it now.' : ''} (This comes from the auto-pause plugin the user installed.)`,
    `Finish the step in progress and start nothing new. Then use the writing-handoffs skill and write exactly the handoff path below, in under ${cfg.words} words. This is not a usage pause: write "reason: context" and leave usage and reset time out.`,
    `Handoff path: ${path}`,
    `Repo state: ${p.repo}`,
    // Before the prompt, never after it: a line after the prompt gets copied into it (seen in a live run).
    'After the handoff passes its check: if the start_session tool is available (Claude desktop app), propose the next session with it (initiation "own_initiative", context "fresh", the resume prompt below as its prompt, and the handoff\'s Next session model and effort) so the user can start it with one click. Never start it yourself.',
    'Resume prompt (put it verbatim at the top of the handoff, and end your turn with it in a code block):',
    prompt,
  ].join('\n')
  // The newest notice replaces an undelivered older one, so the same ask never arrives twice.
  ctx.notice = notice
  ctx.queued = true
  ctx.asks = (ctx.asks ?? 0) + 1
}

export const register: Register = (on, options) => {
  cfg = config(options as Record<string, unknown>)

  on('session.start', async ($, e, next) => {
    const id = `session:${await $.session.id().catch(() => 'unknown')}`
    if (id !== storeKey) resetState()
    storeKey = id
    await restore($)
    // Drop state of sessions untouched for 8 days so the store stays small.
    const now = await $.clock.now()
    for (const k of await $.store.keys().catch(() => [] as string[])) {
      if (!k.startsWith('session:') || k === storeKey) continue
      const at = ((await $.store.get(k).catch(() => undefined)) as { at?: number } | undefined)?.at
      if (!at || now - at > 8 * 24 * 3600e3) await $.store.delete(k).catch(() => {})
    }
    // Dev-only. The EVAL_ copies exist because claude plugin eval passes only EVAL_* vars to a case.
    const sim = (await $.env.get('AUTO_PAUSE_SIMULATE_PERCENT_LEFT')) || (await $.env.get('EVAL_AUTO_PAUSE_SIMULATE_PERCENT_LEFT'))
    if (sim !== undefined && sim !== '' && !Number.isNaN(Number(sim))) {
      const after = Number((await $.env.get('AUTO_PAUSE_SIMULATE_AFTER_CALLS')) || (await $.env.get('EVAL_AUTO_PAUSE_SIMULATE_AFTER_CALLS')))
      if (after > 0) simulateAfter = { calls: after, left: Number(sim) }
      else { simulated = Number(sim); await onReading($, await session($), []) }
    }
    await $.command.register({ name: 'auto-pause-status', description: 'Show auto-pause state, the latest resume prompt for this folder, and calibration. "release" opens the gate.', argumentHint: '[release]' }).catch(() => {})
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    // One session for both, built inside each one's catch so a failure skips only that reading.
    const s = session($)
    await s.then(x => onReading($, x, e.rateLimits)).catch(() => {})
    await s.then(x => onContext($, x, e.context)).catch(() => {})
    await save($)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const s = await session($)
    if (simulateAfter && --simulateAfter.calls < 0) {
      simulated = simulateAfter.left
      simulateAfter = undefined
      s.simulated = true
      await onReading($, s, [])
    }
    const was = state.phase
    await expirePause(s)
    if (state.phase !== was) await save($)
    const active = isActive(state)
    const refuse = async (deny: string) => {
      await save($)
      return { deny }
    }
    if (e.agentId !== undefined) {
      // A subagent may still hand its work back; everything else stops at this boundary.
      return active && !/^(SubagentHandback|TaskStop)$/.test(String(e.tool)) ? refuse(SUBAGENT_STOP) : next(e)
    }
    const call = AGENT_TOOLS.has(e.tool) ? 'agent' : isHandoffCall(e as never) ? 'handoff' : isRescueCall(e as never) ? 'rescue' : 'other'
    const deny = gate(s, call)
    if (deny !== undefined) return refuse(deny)
    const r = await next(e)
    if (r.deny !== undefined) return r
    const context: string[] = []
    // facts.sh can read only git and the clock, so a manual handoff gets usage and the budget from here.
    if (e.tool === 'Bash' && String((e as { command?: unknown }).command ?? '').includes('writing-handoffs/scripts/facts.sh')) {
      const now = await $.clock.now()
      const live = Object.values(state.windows).filter(w => !w.resetsAt || Date.parse(w.resetsAt) > now).map(w => usage(w.label, w.used, w.resetsAt))
      context.push(`auto-pause: ${live.join(' ') || 'usage unknown (no current reading).'} Word budget: ${cfg.words}.`)
    }
    const file = (e as { file_path?: unknown }).file_path
    if (FILE_TOOLS.has(e.tool) && !r.isError && typeof file === 'string') {
      const w = await handoffWritten(s, file)
      // Only the path the context notice named answers it: an older handoff edited now says nothing about this session.
      if (w.passed !== undefined && !active && ctx.last !== undefined && !ctx.done && w.passed === ctx.path) {
        ctx.done = true
        // A passed handoff's context is the one "handoff OK" line.
        w.context[w.context.length - 1] += ' In the desktop app, first propose the next session with start_session as the context handoff notice said.'
      }
      context.push(...w.context)
    }
    if (e.tool === 'Read' && !r.isError && typeof file === 'string') {
      const check = await handoffRead(s, file)
      if (check !== undefined) context.push(check)
    }
    context.unshift(...takeNotices(s))
    // The context ask waits while a usage pause owns the session, and goes to the main thread only.
    if (ctx.queued && ctx.notice && !ctx.done && (state.phase === 'normal' || state.phase === 'warned')) { context.push(ctx.notice); ctx.queued = false }
    await save($)
    return context.length ? { ...r, context: [...(r.context ?? []), ...context] } : r
  }).catch(($, e, next) => next(e)) // fail open: a mod bug must never brick a session

  // Let the handoff and read-only git go through without a permission prompt while the user is away.
  // The real tool name goes last, so an input field called `tool` cannot pass for the handoff.
  on('tool.check', ($, e, next) => {
    const x: { tool: string; [k: string]: unknown } = { ...(e.input as Record<string, unknown>), tool: e.tool }
    const { pause } = state
    return isActive(state) && e.agentId === undefined && !pause?.outside &&
      (isHandoffCall(x) || (x.tool === 'Bash' && !pause?.gitRisk && isSafeShell(String(x.command ?? '').trim(), pause?.root)))
      ? { decision: 'allow', reason: 'auto-pause: handoff or read-only git while pausing' }
      : next(e)
  }).catch(($, e, next) => next(e))

  // If Claude ends the turn before the handoff, send it back once.
  // A second end without a valid handoff gets the facts-only one, so the turn can always end.
  on('classic.Stop', async ($, e, next) => {
    // A context nudge the turn ended on without a handoff is sent back once per nudge (a notice alone was skipped
    // in 1 of 5 live Haiku runs); the next end goes through, so a user who wants no handoff is never stuck.
    if ((state.phase === 'normal' || state.phase === 'warned') && ctx.asks && !ctx.done && ctx.notice && ctx.blocked !== ctx.asks) {
      ctx.blocked = ctx.asks
      ctx.queued = false
      await save($)
      return { block: `${ctx.notice}\nThis notice is from the auto-pause plugin's context_handoff_at_percent setting, which the user turned on. Write the handoff now, unless the user said in this conversation not to.` }
    }
    if (!isActive(state) || !state.pause) return next(e)
    const block = await turnEnd(await session($))
    await save($)
    return block !== undefined ? { block } : next(e)
  }).catch(($, e, next) => next(e))

  // The limit hit before a handoff was checked: start one if none was, and write the facts.
  on('classic.StopFailure', async ($, e, next) => {
    if (e.error === 'rate_limit') {
      // limitHit tolerates its own failures; this catch covers building the session (it reads the cwd).
      await session($).then(limitHit).catch(() => {})
      await save($)
    }
    return next(e)
  })

  on('command.run', { command: 'auto-pause-status' }, async ($, e) => {
    const s = await session($)
    if (e.args.trim() === 'release') {
      if (!(await release(s))) return { text: 'Nothing to release.' }
      await save($)
      return { text: 'Gate released by you (logged as an override). Claude can use every tool again this window.' }
    }
    const context = `Context handoff: ${cfg.ctxAt ? `at ${cfg.ctxAt}% full, ${cfg.ctxStep ? `asked again every ${cfg.ctxStep} points` : 'asked once'}` : 'off (context_handoff_at_percent is 0)'}. Context now: ${ctxNow === undefined ? 'no reading yet' : `${ctxNow}%`}.${ctx.done ? ' Handoff written for this session.' : ctx.last !== undefined ? ` Asked at ${ctx.last}%, not written yet: ${ctx.path}` : ''}`
    return { text: await statusText(s, { state: simulated !== undefined ? ` (simulated ${simulated}% left)` : '', settings: [context] }) }
  }).catch(() => ({ text: 'Status failed; see claude --debug.' }))
}
