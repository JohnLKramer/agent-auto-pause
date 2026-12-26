import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { nodeIo } from '../../codex/io.ts'
import { loadSettings } from '../../codex/settings.ts'
import { stateFile, withState } from '../../codex/store.ts'

const run = promisify(execFile)
const tmp = () => mkdtempSync(join(tmpdir(), 'auto-pause-store-'))

test('state starts fresh and is kept between calls', async () => {
  const dir = tmp()
  await withState(dir, 's1', async (state, extra) => {
    assert.equal(state.phase, 'normal')
    assert.deepEqual(extra, { userTexts: [], editedPaths: [], todos: [], told: [] })
    state.phase = 'warned'
    state.windows.five_hour = { key: 'k', used: 93, label: '5-hour', fired: ['warn'] }
    extra.told.push('no-usage')
  })
  const got = await withState(dir, 's1', async (state, extra) => [state.phase, state.windows.five_hour?.fired, extra.told])
  assert.deepEqual(got, ['warned', ['warn'], ['no-usage']])
  // Sessions do not share state.
  assert.equal(await withState(dir, 's2', async state => state.phase), 'normal')
})

test('a failing fn saves nothing and releases the lock', async () => {
  const dir = tmp()
  await assert.rejects(withState(dir, 's1', async state => { state.phase = 'paused'; throw new Error('boom') }), /boom/)
  assert.equal(await withState(dir, 's1', async state => state.phase), 'normal')
  assert.equal(existsSync(`${stateFile(dir, 's1')}.lock`), false)
})

test('20 concurrent withState increments are all kept', async () => {
  const dir = tmp()
  const worker = join(import.meta.dirname, 'store-worker.ts')
  await Promise.all(Array.from({ length: 20 }, (_, i) => run(process.execPath, [worker, dir, 's1', String(i)])))
  const texts = await withState(dir, 's1', async (_s, extra) => extra.userTexts)
  assert.equal(texts.length, 20)
  assert.deepEqual([...texts].sort((a, b) => Number(a) - Number(b)), Array.from({ length: 20 }, (_, i) => String(i)))
})

test('corrupt state file throws naming the file', async () => {
  const dir = tmp()
  const file = stateFile(dir, 's1')
  await withState(dir, 's1', async () => undefined)
  for (const bad of ['{"state":', '[]', '{"state":{"phase":"normal"}}', '{"state":{"phase":"normal","windows":{},"checked":[],"hasData":false},"extra":{"userTexts":"x"}}']) {
    writeFileSync(file, bad)
    let ran = false
    await assert.rejects(withState(dir, 's1', async () => { ran = true }), (e: Error) => e.message.includes(file))
    assert.equal(ran, false)
  }
})

test('a session id that is not a plain name throws', async () => {
  await assert.rejects(withState(tmp(), '../x', async () => undefined), /session id/)
})

test('a lock older than 30 s is removed', async () => {
  const dir = tmp()
  await withState(dir, 's1', async () => undefined)
  const lock = `${stateFile(dir, 's1')}.lock`
  mkdirSync(lock)
  const old = new Date(Date.now() - 31_000)
  utimesSync(lock, old, old)
  assert.equal(await withState(dir, 's1', async state => state.phase), 'normal')
})

test('a held lock gives up after 5 s naming the file', { timeout: 15_000 }, async () => {
  const dir = tmp()
  await withState(dir, 's1', async () => undefined)
  const lock = `${stateFile(dir, 's1')}.lock`
  mkdirSync(lock)
  const t = Date.now()
  await assert.rejects(withState(dir, 's1', async () => undefined), (e: Error) => e.message.includes(lock))
  assert.ok(Date.now() - t >= 4900)
})

test('corrupt settings file throws naming the file', () => {
  const home = tmp()
  const file = join(home, 'auto-pause.json')
  for (const bad of ['{"warn_at_percent_left": ', '[1]', '"x"', 'null']) {
    writeFileSync(file, bad)
    assert.throws(() => loadSettings(home), (e: Error) => e.message.includes(file))
  }
})

test('settings: a missing file means defaults; a valid file is applied', () => {
  const home = tmp()
  assert.equal(loadSettings(home).warn.five_hour, 7)
  writeFileSync(join(home, 'auto-pause.json'), JSON.stringify({ warn_at_percent_left: 10, handoff_dir: 'notes/handoffs' }))
  const cfg = loadSettings(home)
  assert.equal(cfg.warn.five_hour, 10)
  assert.equal(cfg.dir, 'notes/handoffs')
})

test('nodeIo: store, notify, files, stat and git', async () => {
  const cwd = tmp()
  const data = tmp()
  const notices: string[] = []
  const io = nodeIo(cwd, data, notices)

  assert.equal(await io.get('calibration'), undefined)
  await io.set('calibration', { n: 1 })
  await io.set('last:/a/b', { path: '/a/b/x.md' })
  assert.deepEqual(await nodeIo(cwd, data, []).get('calibration'), { n: 1 })
  assert.deepEqual(await io.get('last:/a/b'), { path: '/a/b/x.md' })
  writeFileSync(join(data, 'store.json'), '{oops')
  await assert.rejects(io.get('calibration'), (e: Error) => e.message.includes(join(data, 'store.json')))

  await io.notify('hello')
  assert.deepEqual(notices, ['hello'])
  assert.ok(Math.abs((await io.now()) - Date.now()) < 1000)

  // Relative paths are taken from cwd; write creates the folder.
  assert.equal(await io.write('.handoffs/a.md', 'text'), true)
  assert.equal(readFileSync(join(cwd, '.handoffs/a.md'), 'utf8'), 'text')
  assert.equal(await io.read(join(cwd, '.handoffs/a.md')), 'text')
  assert.equal(await io.read('missing.md'), undefined)
  assert.equal(await io.exists('.handoffs/a.md'), true)
  assert.equal(await io.exists('missing.md'), false)
  assert.equal(await io.write(join(cwd, '.handoffs/a.md', 'under-a-file.md'), 'x'), false)

  assert.deepEqual(await io.stat('.handoffs/a.md'), { kind: 'file', isLink: false, realPath: undefined })
  assert.equal((await io.stat('.handoffs'))?.kind, 'dir')
  assert.equal(await io.stat('missing.md'), undefined)
  symlinkSync('/etc', join(cwd, 'out'))
  symlinkSync(join(cwd, 'nowhere'), join(cwd, 'dangling'))
  assert.equal((await io.stat('out'))?.isLink, true)
  const resolved = await io.stat('out', true)
  assert.equal(resolved?.kind, 'dir')
  assert.equal(resolved?.isLink, true)
  assert.match(resolved?.realPath ?? '', /\/etc$/)
  assert.equal((await io.stat('dangling'))?.isLink, true)
  assert.equal(await io.stat('dangling', true), undefined)

  assert.equal(await io.git(['rev-parse', '--show-toplevel']), '')
  await run('git', ['init', '-q'], { cwd })
  assert.ok((await io.git(['rev-parse', '--show-toplevel'])).endsWith(cwd.split('/').at(-1)!))
  assert.equal(await io.git(['not-a-command']), '')
})
