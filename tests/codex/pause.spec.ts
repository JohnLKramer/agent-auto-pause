import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { addFile, ctx, denied, post, pre, prompt, run, stop, world } from './run.ts'
import type { World } from './run.ts'

const npm = { command: 'npm test' }

// Usage at 96% (4% left, the default pause point), seen on a prompt: returns the notice's path and resume prompt.
async function pause(w: World) {
  w.at(96)
  const notice = ctx(await prompt(w, 'keep going'))
  const path = /^Handoff path: (.+)$/m.exec(notice)?.[1]
  assert.ok(path, `no handoff path in: ${notice}`)
  const resume = notice.split(/^Resume prompt.*:$/m)[1]?.trim()
  assert.ok(resume, `no resume prompt in: ${notice}`)
  return { notice, path, resume }
}

// The 5 grace calls, then one more non-handoff call: the session is locked.
async function lock(w: World) {
  const p = await pause(w)
  for (let i = 0; i < 5; i++) assert.equal(denied(await pre(w, 'Bash', npm)), false, `grace call ${i + 1} was denied`)
  assert.equal(denied(await pre(w, 'Bash', npm)), true)
  return p
}

const handoff = (resume: string, head: string, more = '') => `# Handoff: app

\`\`\`text
${resume}
\`\`\`

## Goal
Fix the login bug · Done when: tests pass

## Status
- In progress: src/a.ts

## Next steps
1. Finish src/a.ts.

## Repo state
main · ${head} · uncommitted: src/a.ts
${more}`

test('session start says it is active', async () => {
  const w = world()
  const r = await run({ hook_event_name: 'SessionStart', source: 'startup' }, w)
  assert.match(r.systemMessage, /auto-pause active/)
  assert.equal(r.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(ctx(r), /\.handoffs\//)
})

test('warns at 7% left, pauses at 4% with path and resume prompt', async () => {
  const w = world()
  w.at(93)
  const warn = await prompt(w, 'start')
  assert.equal(warn.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(ctx(warn), /AUTO-PAUSE: warning/)
  w.at(96)
  const r = await post(w, 'Bash', { command: 'ls' })
  assert.equal(r.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(ctx(r), /Handoff path: .*\.handoffs\//)
  assert.match(ctx(r), /Resume prompt/)
  assert.match(ctx(r), new RegExp(`Resume paused work in ${w.root}`))
  // A notice is delivered once.
  assert.equal(ctx(await post(w, 'Bash', { command: 'ls' })), '')
})

test('locks after 5 tool calls; handoff patch and git status still pass', async () => {
  const w = world()
  const { path } = await pause(w)
  for (let i = 0; i < 5; i++) assert.equal(denied(await pre(w, 'Bash', npm)), false)
  const r = await pre(w, 'Bash', npm)
  assert.equal(r.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /AUTO-PAUSE gate/)
  // Codex reads files with the shell, so the reason names cat and sed, not Claude's Read tool.
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /cat or sed -n/)
  assert.doesNotMatch(r.hookSpecificOutput.permissionDecisionReason, /use Read/)
  assert.equal(denied(await pre(w, 'apply_patch', { command: addFile(path) })), false)
  assert.equal(denied(await pre(w, 'apply_patch', { command: addFile(relative(w.root, path)) })), false)
  assert.equal(denied(await pre(w, 'Bash', { command: 'git status' })), false)
  assert.equal(denied(await pre(w, 'update_plan', { plan: [] })), false)
  assert.equal(denied(await pre(w, 'Bash', { command: 'git status | sh' })), true)
})

test('parallel sessions with UUIDv7 ids pausing in the same minute get different paths', async () => {
  const w = world()
  // UUIDv7: the first characters are the timestamp, so sessions started close together share them.
  w.session = '019b5c2a-7e10-7000-8000-00000000000a'
  const a = (await pause(w)).path
  w.session = '019b5c2a-7e10-7000-8000-00000000000b'
  const b = (await pause(w)).path
  assert.notEqual(a, b)
  assert.ok(!a.includes('019b5c'), a)
})

test('spawn_agent is denied while pausing', async () => {
  const w = world()
  assert.equal(denied(await pre(w, 'spawn_agent', { message: 'go' })), false)
  await pause(w)
  const r = await pre(w, 'spawn_agent', { message: 'go' })
  assert.equal(denied(r), true)
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /no new subagents/)
})

test('patch with handoff plus another file is denied; Move to is denied', async () => {
  const w = world()
  const { path } = await lock(w)
  const both = `*** Begin Patch\n*** Add File: ${path}\n+x\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch\n`
  assert.equal(denied(await pre(w, 'apply_patch', { command: both })), true)
  const move = `*** Begin Patch\n*** Update File: ${path}\n*** Move to: src/b.md\n@@\n-x\n+y\n*** End Patch\n`
  assert.equal(denied(await pre(w, 'apply_patch', { command: move })), true)
  const other = join(dirname(path), 'other.md')
  assert.equal(denied(await pre(w, 'apply_patch', { command: addFile(other) })), true)
  assert.equal(denied(await pre(w, 'apply_patch', { command: addFile(path) })), false)
})

test('cat ../x, cat /etc/hosts and cat through an outward symlink are denied; cat src/a.ts passes', async () => {
  const w = world()
  writeFileSync(join(w.root, '..', 'x'), 'outside\n')
  symlinkSync(join(w.root, '..', 'x'), join(w.root, 'src', 'link'))
  await lock(w)
  for (const command of ['cat ../x', 'cat /etc/hosts', 'cat src/link', 'cat src/a.ts ../x', 'sed -n 1p ../x', 'cat ~/x', 'cat -n src/a.ts', 'cat src/a.ts > src/b.ts', 'cat src/a.ts; rm src/a.ts'])
    assert.equal(denied(await pre(w, 'Bash', { command })), true, command)
  for (const command of ['cat src/a.ts', 'sed -n 1,5p src/a.ts', 'cat ./src/a.ts'])
    assert.equal(denied(await pre(w, 'Bash', { command })), false, command)
})

test('PermissionRequest allows the handoff patch and git status, not cat or npm', async () => {
  const w = world()
  const ask = (tool_name: string, tool_input: object) => run({ hook_event_name: 'PermissionRequest', tool_name, tool_input }, w)
  const allowed = (r: any) => r?.hookSpecificOutput?.decision?.behavior === 'allow'
  // Not pausing: nothing is approved.
  assert.deepEqual(await ask('Bash', { command: 'git status' }), {})
  const { path } = await pause(w)
  const r = await ask('apply_patch', { command: addFile(path) })
  assert.deepEqual(r, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
  assert.equal(allowed(await ask('Bash', { command: 'git status' })), true)
  assert.deepEqual(await ask('Bash', { command: 'cat src/a.ts' }), {})
  assert.deepEqual(await ask('Bash', { command: 'npm test' }), {})
  assert.deepEqual(await ask('apply_patch', { command: addFile('src/a.md') }), {})
})

test('PermissionRequest approves no git in a repo whose config runs programs, and nothing through an outward handoff folder', async () => {
  const risky = world()
  risky.git('config', '--local', 'diff.external', 'sh')
  const { path } = await pause(risky)
  const ask = (w: World, tool_name: string, tool_input: object) => run({ hook_event_name: 'PermissionRequest', tool_name, tool_input }, w)
  assert.deepEqual(await ask(risky, 'Bash', { command: 'git status' }), {})
  assert.equal((await ask(risky, 'apply_patch', { command: addFile(path) })).hookSpecificOutput?.decision?.behavior, 'allow')

  const out = world()
  const away = join(out.root, '..', 'elsewhere')
  mkdirSync(away)
  symlinkSync(away, join(out.root, '.handoffs'))
  const p = await pause(out)
  assert.deepEqual(await ask(out, 'apply_patch', { command: addFile(p.path) }), {})
  assert.deepEqual(await ask(out, 'Bash', { command: 'git status' }), {})
})

test('a valid handoff unlocks, appends session facts with the last prompts, edited files and plan', async () => {
  const w = world()
  w.at(50)
  await prompt(w, 'first ask: fix the login bug')
  writeFileSync(join(w.root, 'src', 'a.ts'), 'export const a = 2\n')
  await post(w, 'apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1\n+export const a = 2\n*** End Patch\n' })
  await post(w, 'update_plan', { explanation: 'plan', plan: [{ step: 'Find the bug', status: 'completed' }, { step: 'Fix the bug', status: 'in_progress' }] })
  const { path, resume } = await lock(w)
  const head = w.git('rev-parse', '--short', 'HEAD')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, handoff(resume, head))
  const r = await post(w, 'apply_patch', { command: addFile(relative(w.root, path)) })
  assert.match(ctx(r), /AUTO-PAUSE: handoff OK/)
  assert.equal(denied(await pre(w, 'Bash', npm)), false)
  const text = readFileSync(path, 'utf8')
  assert.match(text, /## Session facts/)
  assert.match(text, /"first ask: fix the login bug"/)
  assert.match(text, /"keep going"/)
  assert.match(text, /Files edited in the old session: src\/a\.ts/)
  assert.match(text, /\[x\] Find the bug · \[>\] Fix the bug/)
})

test('a handoff missing a section lists the problem', async () => {
  const w = world()
  const { path, resume } = await lock(w)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, handoff(resume, w.git('rev-parse', '--short', 'HEAD')).replace(/## Next steps\n1\. Finish src\/a\.ts\.\n/, ''))
  const r = await post(w, 'apply_patch', { command: addFile(path) })
  assert.match(ctx(r), /the handoff needs fixes/)
  assert.match(ctx(r), /Add the "## Next steps" section/)
  assert.equal(denied(await pre(w, 'Bash', npm)), true)
})

test('Stop blocks once, then writes the facts-only handoff', async () => {
  const w = world()
  const { path } = await pause(w)
  const first = await stop(w)
  assert.equal(first.decision, 'block')
  assert.match(first.reason, /Write the handoff now/)
  const second = await stop(w, true)
  assert.equal(second.decision, undefined)
  assert.match(second.systemMessage, /Facts-only handoff written/)
  assert.ok(existsSync(path))
  assert.match(readFileSync(path, 'utf8'), /^# Handoff: facts only/)
  assert.match(readFileSync(path, 'utf8'), /keep going/)
  // The pause is over: tools run again.
  for (let i = 0; i < 7; i++) assert.equal(denied(await pre(w, 'Bash', npm)), false)
})

test('no usage after a full turn: one systemMessage saying auto-pause is inactive', async () => {
  const w = world() // the log holds no token_count yet
  assert.equal((await prompt(w, 'hello')).systemMessage, undefined)
  const r = await stop(w)
  assert.deepEqual(Object.keys(r), ['systemMessage'])
  assert.match(r.systemMessage, /auto-pause is inactive/)
  assert.ok(r.systemMessage.includes(w.transcript), r.systemMessage)
  assert.deepEqual(await stop(w), {})
  // A null transcript path is reported the same way, in its own session.
  const n = world()
  assert.match((await run({ hook_event_name: 'Stop', stop_hook_active: false, transcript_path: null }, n)).systemMessage, /inactive.*no transcript/i)
})

test('corrupt state: PreToolUse does not deny and reports the file', async () => {
  const w = world()
  await pause(w)
  const file = join(w.data, 'sessions', `${w.session}.json`)
  writeFileSync(file, '{"state":')
  const r = await pre(w, 'Bash', npm)
  assert.equal(denied(r), false)
  assert.match(r.systemMessage, /^auto-pause error: /)
  assert.ok(r.systemMessage.includes(file), r.systemMessage)
})

test('a broken settings file or bad input fails open and says why', async () => {
  const w = world()
  writeFileSync(join(w.home, 'auto-pause.json'), '{ nope')
  const r = await pre(w, 'Bash', npm)
  assert.equal(denied(r), false)
  assert.ok(r.systemMessage.includes(join(w.home, 'auto-pause.json')), r.systemMessage)
  assert.match((await run({}, world(), 'not json')).systemMessage, /^auto-pause error: /)
  const bad = world()
  bad.session = '../escape'
  assert.match((await pre(bad, 'Bash', npm)).systemMessage, /^auto-pause error: .*session id/)
})

test('settings out of range are shown at session start', async () => {
  const w = world()
  writeFileSync(join(w.home, 'auto-pause.json'), JSON.stringify({ pause_at_percent_left: 400, handoff_dir: 'notes' }))
  const r = await run({ hook_event_name: 'SessionStart', source: 'startup' }, w)
  assert.match(r.systemMessage, /auto-pause active/)
  assert.match(r.systemMessage, /pause_at_percent_left "400" is out of range/)
  assert.match(ctx(r), /notes\//)
})

test('AUTO_PAUSE_SIMULATE_PERCENT_LEFT overrides the 5-hour reading', async () => {
  const w = world()
  w.at(50)
  w.env.AUTO_PAUSE_SIMULATE_PERCENT_LEFT = '4'
  assert.match(ctx(await prompt(w, 'go')), /pause threshold reached\. 5-hour usage 96% used \(4% left\)/)
  const bad = world()
  bad.at(50)
  bad.env.AUTO_PAUSE_SIMULATE_PERCENT_LEFT = 'lots'
  assert.match((await prompt(bad, 'go')).systemMessage, /AUTO_PAUSE_SIMULATE_PERCENT_LEFT/)
})

// Hook bugs never block a tool, but a busy lock must not open the gate either: PreToolUse falls back to the saved file.
test('lock held past the wait: a locked session still denies other calls; the handoff, a corrupt file and an idle session pass', { timeout: 120_000 }, async () => {
  const hold = (w: World) => mkdirSync(join(w.data, 'sessions', `${w.session}.json.lock`))
  const gated = world()
  await lock(gated)
  const handoffWorld = world()
  const { path } = await lock(handoffWorld)
  const corrupt = world()
  await lock(corrupt)
  writeFileSync(join(corrupt.data, 'sessions', `${corrupt.session}.json`), '{"state":')
  const idle = world()
  idle.at(50)
  await prompt(idle, 'hello')
  for (const w of [gated, handoffWorld, corrupt, idle]) hold(w)
  const t = Date.now()
  const [rm, patch, bad, calm] = await Promise.all([
    pre(gated, 'Bash', { command: 'rm -rf src' }),
    pre(handoffWorld, 'apply_patch', { command: addFile(path) }),
    pre(corrupt, 'Bash', npm),
    pre(idle, 'Bash', npm),
  ])
  assert.ok(Date.now() - t >= 20_000, 'gave up before 20 s')
  assert.equal(denied(rm), true, JSON.stringify(rm))
  assert.match(rm.hookSpecificOutput.permissionDecisionReason, /auto-pause is busy.*retry/i)
  assert.equal(denied(patch), false, JSON.stringify(patch))
  assert.equal(denied(bad), false, JSON.stringify(bad))
  assert.match(bad.systemMessage, /^auto-pause error: /)
  assert.equal(denied(calm), false, JSON.stringify(calm))
})

test('Codex users see Codex wording, never Claude\'s', async () => {
  const w = world()
  const status = (await prompt(w, 'auto-pause status')).reason
  assert.doesNotMatch(status, /Claude|Pro or Max/)
  assert.match(status, /session log/)
  assert.match(status, /inactive/)
  assert.match(status, /Nothing to do yet/)

  const f = world()
  const { path, resume } = await lock(f)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, handoff(resume, f.git('rev-parse', '--short', 'HEAD')).replace(/## Next steps\n1\. Finish src\/a\.ts\.\n/, ''))
  const fixes = ctx(await post(f, 'apply_patch', { command: addFile(path) }))
  assert.match(fixes, /in one apply_patch/)
  await stop(f)
  const second = await stop(f, true)
  assert.match(second.systemMessage, /Facts-only handoff written: .*\. `auto-pause status` shows the resume prompt/)
  assert.doesNotMatch(second.systemMessage, /\/auto-pause-status/)
  const facts = path.replace(/\.md$/, '-facts.md')
  const text = readFileSync(facts, 'utf8')
  assert.match(text, /Codex ended its turn twice/)
  assert.match(text, /A partial handoff from Codex sits beside it/)
  assert.doesNotMatch(text, /Claude/)
})
