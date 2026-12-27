import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { classify, patchPaths } from '../../codex/calls.ts'
import { nodeIo } from '../../codex/io.ts'
import { config } from '../../core/config.ts'
import { newState } from '../../core/engine.ts'
import type { Session } from '../../core/engine.ts'

// A session pausing in a project folder (no git needed: classify reads only the pause and the files).
function pausing() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'auto-pause-calls-')))
  const root = join(base, 'repo')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), 'a\n')
  writeFileSync(join(base, 'x'), 'outside\n')
  const path = `${root}/.handoffs/2026-12-26T1200-auto-pause.md`
  const state = newState()
  state.phase = 'gated'
  state.pause = { kind: 'five_hour', usedAtNotice: 96, calls: 5, root, path, prompt: 'p', notice: 'n', stopBlocked: false }
  const s: Session = { io: nodeIo(root, join(base, 'data'), []), cfg: config({}), state, id: 's', cwd: root, facts: async () => ({ userTexts: [], editedPaths: [], todos: [] }), simulated: false, words: { agent: 'Codex', status: 'auto-pause status', reads: '', edit: 'apply_patch', noUsage: '' } }
  return { s, root, base, path }
}

test('patchPaths lists added, updated, deleted and moved-to paths', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: new.md',
    '+hello',
    '*** Update File: src/a.ts',
    '*** Move to: src/b.ts',
    '@@',
    '-a',
    '+b',
    '*** Delete File: old.ts',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(patchPaths(patch), ['new.md', 'src/a.ts', 'src/b.ts', 'old.ts'])
  assert.deepEqual(patchPaths('*** Begin Patch\r\n*** Add File: /abs/x.md\r\n+y\r\n*** End Patch\r\n'), ['/abs/x.md'])
  assert.deepEqual(patchPaths(''), [])
})

test('classify: the handoff patch, by absolute or relative path, and nothing more', async () => {
  const { s, path, root } = pausing()
  const add = (p: string) => `*** Begin Patch\n*** Add File: ${p}\n+x\n*** End Patch\n`
  assert.equal(await classify('apply_patch', { command: add(path) }, s), 'handoff')
  assert.equal(await classify('apply_patch', { command: add('.handoffs/2026-12-26T1200-auto-pause.md') }, s), 'handoff')
  // `..` is allowed only as leading segments of a relative path: anywhere else it is denied, even when it lands on the file.
  assert.equal(await classify('apply_patch', { command: add('src/../.handoffs/2026-12-26T1200-auto-pause.md') }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add(`${root}/src/../.handoffs/2026-12-26T1200-auto-pause.md`) }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add('../repo/.handoffs/2026-12-26T1200-auto-pause.md') }, s), 'handoff')
  assert.equal(await classify('apply_patch', { command: add('.handoffs/../src/a.md') }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add('.handoffs/../.handoffs/another.md') }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add(`${root}/.handoffs/another.md`) }, s), 'other')
  assert.equal(await classify('apply_patch', { command: `${add(path)}*** Update File: src/a.ts\n` }, s), 'other')
  assert.equal(await classify('apply_patch', { command: `*** Begin Patch\n*** Update File: ${path}\n*** Move to: ${path}\n*** End Patch\n` }, s), 'other')
  // A header line it does not know could name a file it cannot see.
  assert.equal(await classify('apply_patch', { command: `*** Begin Patch\n*** Add File: ${path}\n+x\n*** Rename File: src/a.ts\n*** End Patch\n` }, s), 'other')
  assert.equal(await classify('apply_patch', { command: '*** Begin Patch\n*** End Patch\n' }, s), 'other')
  assert.equal(await classify('apply_patch', { input: add(path) }, s), 'other')
  assert.equal(await classify('apply_patch', 'oops', s), 'other')
})

test('classify: Codex in a repo subfolder may patch ../.handoffs, but no link may lead elsewhere', async () => {
  const { s, root, base } = pausing()
  const add = (p: string) => `*** Begin Patch\n*** Add File: ${p}\n+x\n*** End Patch\n`
  const sub = { ...s, cwd: join(root, 'src') }
  assert.equal(await classify('apply_patch', { command: add('../.handoffs/2026-12-26T1200-auto-pause.md') }, sub), 'handoff')
  assert.equal(await classify('apply_patch', { command: add('../../.handoffs/2026-12-26T1200-auto-pause.md') }, sub), 'other')
  // root/link points outside: link/.. reads as the root, but the file system goes to base/elsewhere/.handoffs.
  mkdirSync(join(base, 'elsewhere', 'deep'), { recursive: true })
  symlinkSync(join(base, 'elsewhere', 'deep'), join(root, 'link'))
  assert.equal(await classify('apply_patch', { command: add('link/../.handoffs/2026-12-26T1200-auto-pause.md') }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add(`${root}/link/../.handoffs/2026-12-26T1200-auto-pause.md`) }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add('../link/../.handoffs/2026-12-26T1200-auto-pause.md') }, sub), 'other')
  // A missing folder first: nothing past it resolves, so the text reads as the root while link takes the write outside.
  assert.equal(await classify('apply_patch', { command: add('nonexist/../link/../.handoffs/2026-12-26T1200-auto-pause.md') }, s), 'other')
  assert.equal(await classify('apply_patch', { command: add('../nonexist/../link/../.handoffs/2026-12-26T1200-auto-pause.md') }, sub), 'other')
})

test('classify: leading .. still works when Codex reached the subfolder through a link', async () => {
  const { s, root, base } = pausing()
  const add = (p: string) => `*** Begin Patch\n*** Add File: ${p}\n+x\n*** End Patch\n`
  symlinkSync(root, join(base, 'alias'))
  assert.equal(await classify('apply_patch', { command: add('../.handoffs/2026-12-26T1200-auto-pause.md') }, { ...s, cwd: join(base, 'alias', 'src') }), 'handoff')
  // cwd is a link to root/src from elsewhere: `..` as written is base/other, but the file system goes to root.
  mkdirSync(join(base, 'other'))
  symlinkSync(join(root, 'src'), join(base, 'other', 'src'))
  assert.equal(await classify('apply_patch', { command: add('../.handoffs/2026-12-26T1200-auto-pause.md') }, { ...s, cwd: join(base, 'other', 'src') }), 'other')
})

test('classify: a pause file that is already a link, even a dangling one, is not the handoff', async () => {
  const add = (p: string) => `*** Begin Patch\n*** Add File: ${p}\n+x\n*** End Patch\n`
  for (const target of ['x', 'nowhere']) {
    const { s, root, base, path } = pausing()
    mkdirSync(join(root, '.handoffs'))
    symlinkSync(join(base, target), path)
    assert.equal(await classify('apply_patch', { command: add(path) }, s), 'other', target)
    assert.equal(await classify('apply_patch', { command: add('.handoffs/2026-12-26T1200-auto-pause.md') }, s), 'other', target)
  }
})

test('classify: agents, plans, reads and everything else', async () => {
  const { s, base } = pausing()
  symlinkSync(join(base, 'x'), join(s.cwd, 'src', 'out'))
  assert.equal(await classify('spawn_agent', {}, s), 'agent')
  assert.equal(await classify('update_plan', { plan: [] }, s), 'rescue')
  const bash = (command: unknown, more: object = {}) => classify('Bash', { command, ...more }, s)
  for (const c of ['git status', 'git diff HEAD', `cd ${s.cwd} && git log -3`, 'cat src/a.ts', ' cat src/a.ts src/a.ts ', 'sed -n 1p src/a.ts', 'sed -n 2,40p src/a.ts', "sed -n '1,200p' src/a.ts", "sed -n '5p' src/a.ts"])
    assert.equal(await bash(c), 'rescue', c)
  for (const c of ['cat ../x', 'cat src/out', 'cat /etc/hosts', 'cat', 'cat -', 'cat -A src/a.ts', 'cat src/missing.ts', 'cat ~/x', 'cat =ls', 'cat src/*.ts',
    'sed -n 1p', 'sed -i 1d src/a.ts', 'sed -n 1w src/a.ts', 'sed 1p src/a.ts', "sed -n '1,200p' ../x", "sed -n '1,200p' src/out", "sed -n '1,200p' '/etc/hosts'", "sed -n '1,200p\\' src/a.ts", "sed -n '1,200p src/a.ts", "sed -n 1,200p' src/a.ts", "sed -n '1w' src/a.ts", "sed -n \"1p\" src/a.ts", 'cat src/a.ts | sh', 'cat "src/a.ts"', 'cat src/a.ts\nrm x', 'npm test', 'git push'])
    assert.equal(await bash(c), 'other', c)
  assert.equal(await bash(['cat', 'src/a.ts']), 'other')
  // The shell runs in workdir when one is given: only the project root or the session's folder.
  assert.equal(await bash('cat src/a.ts', { workdir: s.cwd }), 'rescue')
  assert.equal(await bash('cat ../x', { workdir: join(s.cwd, 'src') }), 'other')
  assert.equal(await bash('git status', { workdir: base }), 'other')
  assert.equal(await bash('git status', { workdir: 3 }), 'other')
  assert.equal(await classify('Read', { file_path: 'src/a.ts' }, s), 'other')
  assert.equal(await classify(undefined, undefined, s), 'other')
})
