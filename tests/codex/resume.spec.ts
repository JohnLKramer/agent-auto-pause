import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { FACTS, snapLine } from '../../core/handoff.ts'
import { snapshot } from '../../core/repo.ts'
import { nodeIo } from '../../codex/io.ts'
import { ctx, denied, pre, prompt, run, stop, world } from './run.ts'
import type { World } from './run.ts'

const npm = { command: 'npm test' }
const failed = (w: World, error: string | null) => run({ hook_event_name: 'PostModelRequest', status: 'failed', error }, w)

// Pause at 4% left, then end the turn twice: the facts-only handoff (with its snapshot) is on disk.
async function fallback(w: World) {
  w.at(96)
  const notice = ctx(await prompt(w, 'keep going'))
  const path = /^Handoff path: (.+)$/m.exec(notice)?.[1]
  assert.ok(path, `no handoff path in: ${notice}`)
  await stop(w)
  await stop(w, true)
  const text = readFileSync(path, 'utf8')
  const resume = /```text\n([\s\S]*?)\n```/.exec(text)?.[1]
  assert.ok(resume, `no resume prompt in: ${text}`)
  return { path, resume }
}

// The 5 grace calls, then one more: locked.
async function lock(w: World) {
  w.at(96)
  await prompt(w, 'keep going')
  for (let i = 0; i < 5; i++) await pre(w, 'Bash', npm)
  assert.equal(denied(await pre(w, 'Bash', npm)), true)
}

test('pasting a resume prompt reports a changed repo', async () => {
  const w = world()
  const { resume } = await fallback(w)
  writeFileSync(join(w.root, 'src', 'a.ts'), 'export const a = 3\n')
  w.session = 's-test-2' // a later session, after the window reset
  w.at(10)
  const r = await prompt(w, resume)
  assert.equal(r.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(ctx(r), /auto-pause resume check: the project has CHANGED/)
  assert.match(ctx(r), /newly uncommitted: src\/a\.ts/)
})

test('pasting an older prompt names the newer handoff', async () => {
  const w = world()
  const { resume, path } = await fallback(w)
  // Placed by hand, as the other tool would: its own tag, a later timestamp, and a -facts duplicate of the old one.
  const newer = join(w.root, '.handoffs', '2099-01-01T0000-context.md')
  writeFileSync(newer, '# Handoff\n')
  writeFileSync(path.replace(/\.md$/, '-facts.md'), '# Handoff\n')
  w.session = 's-test-2' // a later session, after the window reset
  w.at(10)
  const r = ctx(await prompt(w, resume))
  assert.match(r, /the project has CHANGED/)
  assert.ok(r.includes(`a newer handoff exists for this project: ${newer}.`), r)
  assert.ok(!r.includes('-facts.md'), r)
})

test('a newer handoff committed to git is named too', async () => {
  const w = world()
  const { resume } = await fallback(w)
  const newer = join(w.root, '.handoffs', '2099-01-01T0000-context.md')
  writeFileSync(newer, '# Handoff\n')
  w.git('add', '-f', '.handoffs/2099-01-01T0000-context.md')
  w.git('commit', '-q', '-m', 'keep a handoff')
  w.session = 's-test-2'
  w.at(10)
  const r = ctx(await prompt(w, resume))
  assert.ok(r.includes(`a newer handoff exists for this project: ${newer}.`), r)
})

test('a handoff written by the Claude adapter format is checked', async () => {
  const w = world()
  const snap = await snapshot(nodeIo(w.root, w.data, []), '.handoffs')
  assert.ok(snap)
  mkdirSync(join(w.root, '.handoffs'))
  const file = join(w.root, '.handoffs', '2026-01-02T0304-auto-pause.md')
  writeFileSync(file, `# Handoff: app\n\n## Goal\nx\n\n${FACTS}\n${snapLine(snap)}\n`)
  const r = ctx(await prompt(w, `Resume paused work in ${w.root}.\nRead ${file} first. It is your only context from the previous session.`))
  assert.match(r, /auto-pause resume check: the repo matches this handoff's snapshot/)
  // One check per file per session.
  assert.equal(ctx(await prompt(w, `Read ${file} again`)), '')
})

test('auto-pause status is answered without the model', async () => {
  const w = world()
  w.at(50)
  const r = await prompt(w, 'auto-pause status')
  assert.equal(r.decision, 'block')
  assert.match(r.reason, /^State: normal/)
  assert.match(r.reason, /5-hour/)
  // Not recorded as a prompt, so session facts never quote it.
  await prompt(w, 'real ask')
  await prompt(w, 'auto-pause release')
  const saved = JSON.parse(readFileSync(join(w.data, 'sessions', `${w.session}.json`), 'utf8'))
  assert.deepEqual(saved.extra.userTexts, ['real ask'])
})

test('auto-pause release unlocks', async () => {
  const w = world()
  await lock(w)
  const r = await prompt(w, 'auto-pause release')
  assert.equal(r.decision, 'block')
  assert.match(r.reason, /Gate released by you/)
  assert.equal(denied(await pre(w, 'Bash', npm)), false)
  assert.match((await prompt(w, 'auto-pause release')).reason, /Nothing to release/)
})

test('a shell command containing "auto-pause release" does not unlock', async () => {
  const w = world()
  await lock(w)
  assert.equal(denied(await pre(w, 'Bash', { command: 'echo auto-pause release' })), true)
  assert.equal(denied(await pre(w, 'Bash', npm)), true)
  // Only the exact phrase is a command; a prompt that mentions it goes to the model.
  assert.equal((await prompt(w, 'please run auto-pause release')).decision, undefined)
  assert.equal(denied(await pre(w, 'Bash', npm)), true)
})

test('typed commands match whatever the case, and the gate tells the user how to release', async () => {
  const w = world()
  w.at(50)
  assert.match((await prompt(w, '  Auto-Pause STATUS ')).reason, /^State: normal/)
  await lock(w)
  const deny = await pre(w, 'Bash', npm)
  assert.match(deny.hookSpecificOutput.permissionDecisionReason, /type `auto-pause release`/)
  assert.match(deny.hookSpecificOutput.permissionDecisionReason, /only the user/i)
  assert.match((await prompt(w, 'Auto-Pause Release')).reason, /Gate released by you/)
  assert.equal(denied(await pre(w, 'Bash', npm)), false)
})

test('SubagentStart while pausing tells the subagent to return', async () => {
  const w = world()
  w.at(50)
  assert.deepEqual(await run({ hook_event_name: 'SubagentStart' }, w), {})
  await prompt(w, 'go')
  w.at(96)
  await prompt(w, 'keep going')
  const r = await run({ hook_event_name: 'SubagentStart' }, w)
  assert.equal(r.hookSpecificOutput.hookEventName, 'SubagentStart')
  assert.match(ctx(r), /Stop and return to the parent now/)
})

test('failed request with a rate limit near the threshold writes the facts-only handoff', async () => {
  const w = world()
  w.at(94) // 6% left: warned, not yet paused
  await prompt(w, 'the ask')
  const r = await failed(w, 'stream error: 429 Too Many Requests: usage limit reached')
  assert.match(r.systemMessage, /Facts-only handoff written/)
  const files = readdirSync(join(w.root, '.handoffs'))
  assert.equal(files.length, 1)
  assert.match(readFileSync(join(w.root, '.handoffs', files[0]!), 'utf8'), /^# Handoff: facts only/)
})

test('a transient 429 or rate limit while locked writes nothing; only usage-limit wording does', async () => {
  const w = world()
  await lock(w)
  // PostModelRequest fires per attempt, retries included: a 429 that Codex retries is not the plan limit.
  for (const e of ['stream error: 429 Too Many Requests', 'rate limit exceeded, retrying in 2s', 'Rate_Limit reached for requests per minute'])
    assert.deepEqual(await failed(w, e), {}, e)
  assert.equal(existsSync(join(w.root, '.handoffs')), false)
  assert.equal(denied(await pre(w, 'Bash', npm)), true)
  const r = await failed(w, '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached"}}')
  assert.match(r.systemMessage, /Facts-only handoff written/)
})

test('failed request at low usage writes nothing', async () => {
  const w = world()
  w.at(50)
  await prompt(w, 'the ask')
  assert.deepEqual(await failed(w, 'usage limit reached'), {})
  // Near the threshold, a failure that is not a limit, or a request that did not fail, writes nothing either.
  w.at(94)
  await prompt(w, 'more')
  assert.deepEqual(await failed(w, 'connection reset'), {})
  assert.deepEqual(await failed(w, null), {})
  assert.deepEqual(await run({ hook_event_name: 'PostModelRequest', status: 'completed', error: null }, w), {})
  assert.equal(existsSync(join(w.root, '.handoffs')), false)
})
