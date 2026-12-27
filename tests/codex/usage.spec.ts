import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readUsage } from '../../codex/usage.ts'

const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name)
const temp = (name: string, text: string) => {
  const p = join(mkdtempSync(join(tmpdir(), 'auto-pause-usage-')), name)
  writeFileSync(p, text)
  return p
}
const plus = () => readFileSync(fixture('rollout-plus.jsonl'), 'utf8')
const tokenCount = (rateLimits: unknown) =>
  `${JSON.stringify({ timestamp: '2026-01-02T03:05:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rateLimits } })}\n`
const readings = (r: ReturnType<typeof readUsage>) => {
  if ('problem' in r) assert.fail(`unexpected problem: ${r.problem}`)
  return r.readings
}

test('plus plan gives both windows', () => {
  const r = readings(readUsage(fixture('rollout-plus.jsonl')))
  assert.deepEqual(r.map(x => [x.kind, x.label]), [['five_hour', '5-hour'], ['seven_day', '7-day']])
  assert.deepEqual(r.map(x => [x.percentUsed, x.resetsAt]), [[20, '2026-02-02T02:40:00.000Z'], [40.5, '2026-02-07T21:33:20.000Z']])
})

test('30-day window uses the long thresholds', () => {
  assert.deepEqual(readings(readUsage(fixture('rollout-free-30day.jsonl'))).map(x => [x.kind, x.label]), [['seven_day', '30-day']])
})

test('null rate_limits after a good entry keeps the good one', () => {
  const r = readings(readUsage(temp('r.jsonl', readFileSync(fixture('rollout-free-30day.jsonl'), 'utf8') + tokenCount(null))))
  assert.equal(r.length, 1)
  assert.equal(r[0]!.label, '30-day')
})

test('an entry for another limit_id is ignored; one without limit_id counts', () => {
  // rollout-plus.jsonl ends with a "codex_other" entry on a 60-minute window, which would be a problem if read.
  const noId = tokenCount({ primary: { used_percent: 55, window_minutes: 300, resets_at: 1770000000 }, secondary: null })
  assert.deepEqual(readings(readUsage(temp('r.jsonl', plus() + noId))).map(x => [x.kind, x.percentUsed]), [['five_hour', 55]])
})

test('limit_id null counts as absent', () => {
  const nullId = tokenCount({ limit_id: null, primary: { used_percent: 61, window_minutes: 300, resets_at: 1770000000 }, secondary: null })
  assert.deepEqual(readings(readUsage(temp('r.jsonl', plus() + nullId))).map(x => [x.kind, x.percentUsed]), [['five_hour', 61]])
})

test('half-written last line is skipped', () => {
  const p = temp('r.jsonl', plus())
  const before = readUsage(p)
  appendFileSync(p, '{"type":"event_msg","pay')
  assert.deepEqual(readUsage(p), before)
})

test('a reading older than 256 KB is still found', () => {
  const pad = `${JSON.stringify({ timestamp: '2026-01-02T03:06:00.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(1000) }] } })}\n`
  const r = readings(readUsage(temp('r.jsonl', plus() + pad.repeat(400) + tokenCount(null))))
  assert.deepEqual(r.map(x => x.kind), ['five_hour', 'seven_day'])
})

test('no reading, missing file, null path, odd window each give a problem', () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-pause-usage-'))
  const cases: [string, ReturnType<typeof readUsage>, RegExp][] = [
    ['no reading', readUsage(temp('r.jsonl', tokenCount(null))), /no usage reading/i],
    ['empty file', readUsage(temp('r.jsonl', '')), /no usage reading/i],
    ['missing file', readUsage(join(dir, 'gone.jsonl')), /gone\.jsonl/],
    ['null path', readUsage(null), /no transcript/i],
    ['odd window', readUsage(temp('r.jsonl', tokenCount({ limit_id: 'codex', primary: { used_percent: 1, window_minutes: 60, resets_at: 1 }, secondary: null }))), /window_minutes 60/],
    ['no windows', readUsage(temp('r.jsonl', tokenCount({ limit_id: 'codex', primary: null, secondary: null }))), /no usage window/i],
    ['bad percent', readUsage(temp('r.jsonl', tokenCount({ primary: { used_percent: '5', window_minutes: 300 } }))), /used_percent/],
    ['bad resets_at', readUsage(temp('r.jsonl', tokenCount({ primary: { used_percent: 5, window_minutes: 300, resets_at: 'soon' } }))), /resets_at/],
    ['same kind twice', readUsage(temp('r.jsonl', tokenCount({ primary: { used_percent: 5, window_minutes: 300 }, secondary: { used_percent: 6, window_minutes: 300 } }))), /twice/],
    ['rate_limits not an object', readUsage(temp('r.jsonl', tokenCount('full'))), /rate_limits/],
  ]
  for (const [name, r, want] of cases) {
    assert.ok('problem' in r, `${name}: expected a problem, got ${JSON.stringify(r)}`)
    assert.match(r.problem, want, name)
  }
})

test('a reading without resets_at has no resetsAt', () => {
  const r = readings(readUsage(temp('r.jsonl', tokenCount({ primary: { used_percent: 5, window_minutes: 300 } }))))
  assert.deepEqual(r, [{ kind: 'five_hour', percentUsed: 5, resetsAt: undefined, label: '5-hour' }])
})
