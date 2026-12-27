import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ctx, post, world } from './run.ts'

const skill = join(import.meta.dirname, '..', '..', 'skills', 'writing-handoffs')
const read = (p: string) => readFileSync(join(skill, p), 'utf8')
const nextSession = (body: string) => body.split('\n').filter(l => l.startsWith('Next session:'))

test('the handoff skill names both tools, not only Claude Code', () => {
  for (const f of ['SKILL.md', 'references/example.md', 'references/fallback.md']) {
    assert.doesNotMatch(read(f), /new Code session|fresh Claude Code session/, f)
  }
  assert.match(read('SKILL.md'), /a new Claude Code or Codex session/)
})

test('the Next session line suggests a Claude model and a Codex effort, never a Codex model', () => {
  for (const f of ['SKILL.md', 'references/example.md']) {
    const lines = nextSession(read(f))
    assert.equal(lines.length, 1, f)
    assert.match(lines[0]!, /Claude .* · Codex effort /, f)
    assert.doesNotMatch(lines[0]!, /gpt|o\d|codex-/i, f)
  }
})

test('without ${CLAUDE_SKILL_DIR} substituted, the skill says to use its own folder and the session-start handoff folder', () => {
  assert.match(read('SKILL.md'), /If `\$\{CLAUDE_SKILL_DIR\}` was not replaced with a path, use this skill's own folder, and pass the handoff folder named at session start\./)
})

test('after facts.sh runs, Codex adds usage, reset time, word budget and the handoff folder', async () => {
  const w = world()
  writeFileSync(join(w.home, 'auto-pause.json'), JSON.stringify({ handoff_dir: 'notes' }))
  w.at(40)
  const r = ctx(await post(w, 'Bash', { command: `bash "${join(skill, 'scripts', 'facts.sh')}" login-bug notes` }))
  assert.match(r, /^auto-pause: 5-hour usage 40% used \(60% left\), resets /m)
  assert.match(r, /Word budget: 600\./)
  assert.match(r, /Handoff folder: notes\./)
})

test('other shell calls get no facts line', async () => {
  const w = world()
  w.at(40)
  assert.equal(ctx(await post(w, 'Bash', { command: 'npm test' })), '')
})
