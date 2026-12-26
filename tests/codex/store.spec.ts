import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { nodeIo } from '../../codex/io.ts'
import { loadSettings } from '../../codex/settings.ts'
import { LOCK_WAIT_MS, LockTimeout, STALE_MS, readSaved, stateFile, withLock, withState } from '../../codex/store.ts'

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

test('a lock older than the stale age is removed; one only past the 30 s hook timeout is not', async () => {
  assert.ok(STALE_MS > 30_000, `stale age ${STALE_MS} ms must exceed the 30 s hook timeout`)
  const dir = tmp()
  await withState(dir, 's1', async () => undefined)
  const lock = `${stateFile(dir, 's1')}.lock`
  mkdirSync(lock)
  const recent = new Date(Date.now() - 31_000)
  utimesSync(lock, recent, recent)
  await assert.rejects(withState(dir, 's1', async () => undefined, 200), LockTimeout)
  assert.equal(existsSync(lock), true)
  const old = new Date(Date.now() - STALE_MS - 1000)
  utimesSync(lock, old, old)
  assert.equal(await withState(dir, 's1', async state => state.phase), 'normal')
})

test('a held lock gives up with LockTimeout naming the file; the default wait stays under the hook timeout', async () => {
  assert.ok(LOCK_WAIT_MS >= 20_000 && LOCK_WAIT_MS <= 25_000, `wait ${LOCK_WAIT_MS} ms`)
  const dir = tmp()
  await withState(dir, 's1', async () => undefined)
  const lock = `${stateFile(dir, 's1')}.lock`
  mkdirSync(lock)
  const t = Date.now()
  await assert.rejects(withState(dir, 's1', async () => undefined, 300), (e: Error) => e instanceof LockTimeout && e.message.includes(lock))
  assert.ok(Date.now() - t >= 290)
})

test('a holder whose lock was taken over does not remove the new holder\'s lock', async () => {
  const dir = tmp()
  const lock = `${stateFile(dir, 's1')}.lock`
  await withLock(stateFile(dir, 's1'), async () => {
    // Another process judged this lock stale, removed it and took its own.
    rmSync(lock, { recursive: true })
    mkdirSync(lock)
  })
  assert.equal(existsSync(lock), true)
})

test('a lock cleared and retaken while this process was about to clear it is left to its new holder', async () => {
  const dir = tmp()
  const file = join(dir, 'f.json')
  const lock = `${file}.lock`
  mkdirSync(lock)
  const old = new Date(Date.now() - STALE_MS - 1000)
  utimesSync(lock, old, old)
  let ran = false
  const retake = () => {
    if (ran) return
    ran = true
    // Between this process seeing the dead lock and clearing it, another hook cleared it and a third took it.
    rmSync(lock, { recursive: true })
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner'), 'C')
  }
  await assert.rejects(withLock(file, async () => undefined, { waitMs: 200, beforeClear: retake }), LockTimeout)
  assert.ok(ran)
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), 'C')
  assert.equal(existsSync(`${lock}.clear`), false)
})

test('a clear lock left by a dead remover throws naming it', async () => {
  const dir = tmp()
  const file = join(dir, 'f.json')
  const lock = `${file}.lock`
  const old = new Date(Date.now() - STALE_MS - 1000)
  for (const d of [lock, `${lock}.clear`]) { mkdirSync(d); utimesSync(d, old, old) }
  await assert.rejects(withLock(file, async () => undefined, { waitMs: 200 }), (e: Error) => !(e instanceof LockTimeout) && e.message.includes(`${lock}.clear`))
})

test('a dead lock another remover is clearing is waited on, then gives up with LockTimeout', async () => {
  const dir = tmp()
  const file = join(dir, 'f.json')
  const lock = `${file}.lock`
  mkdirSync(lock)
  const old = new Date(Date.now() - STALE_MS - 1000)
  utimesSync(lock, old, old)
  mkdirSync(`${lock}.clear`) // young: a remover is at work
  let looks = 0
  const t = Date.now()
  await assert.rejects(withLock(file, async () => undefined, { waitMs: 300, beforeClear: () => { looks++ } }), LockTimeout)
  assert.ok(Date.now() - t >= 290)
  // It slept between tries (20 ms) rather than spinning.
  assert.ok(looks < 50, `${looks} tries in 300 ms`)
  assert.equal(existsSync(lock), true)
})

// Real processes taking turns at a dead lock. The race needs a remover to stall between seeing the dead lock and
// clearing it, which this cannot force (the test above does); it checks the processes never hold the lock together.
test('processes racing to clear a dead lock never hold it together', async () => {
  const dir = tmp()
  const file = join(dir, 'f.json')
  const log = join(dir, 'log')
  writeFileSync(log, '')
  const worker = join(import.meta.dirname, 'lock-worker.ts')
  for (let round = 0; round < 5; round++) {
    mkdirSync(`${file}.lock`)
    const old = new Date(Date.now() - STALE_MS - 1000)
    utimesSync(`${file}.lock`, old, old)
    await Promise.all(Array.from({ length: 12 }, () => run(process.execPath, [worker, file, log])))
  }
  const lines = readFileSync(log, 'utf8').trim().split('\n')
  assert.equal(lines.length, 5 * 12 * 2)
  for (let i = 0; i < lines.length; i += 2) assert.equal(lines[i + 1], `-${lines[i]!.slice(1)}`, `two holders at line ${i + 1}:\n${lines.slice(Math.max(0, i - 2), i + 4).join('\n')}`)
  assert.equal(existsSync(`${file}.lock`), false)
})

test('readSaved reads the state without the lock', async () => {
  const dir = tmp()
  assert.equal(readSaved(dir, 's1'), undefined)
  await withState(dir, 's1', async state => { state.phase = 'gated' })
  mkdirSync(`${stateFile(dir, 's1')}.lock`)
  assert.equal(readSaved(dir, 's1')?.state.phase, 'gated')
  writeFileSync(stateFile(dir, 's1'), '{"state":')
  assert.throws(() => readSaved(dir, 's1'), (e: Error) => e.message.includes(stateFile(dir, 's1')))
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
