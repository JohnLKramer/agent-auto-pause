import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Runs codex/hook.mjs the way Codex does: one process per event, the event as JSON on stdin.
// A world is a temp git repo (one commit, src/a.ts) with its own PLUGIN_DATA, CODEX_HOME and usage log.

export const HOOK = join(import.meta.dirname, '..', '..', 'codex', 'hook.mjs')

export type World = {
  root: string // the repo (real path, so it matches what git reports)
  data: string // PLUGIN_DATA
  home: string // CODEX_HOME
  transcript: string // the rollout log Codex names as transcript_path
  session: string
  env: Record<string, string>
  at(percentUsed: number): void // the log's latest reading: this much of the 300-minute window used
  git(...args: string[]): string
}

const RESETS_IN_S = 3600

export function world(): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'auto-pause-codex-')))
  const root = join(base, 'repo')
  const data = join(base, 'data')
  const home = join(base, 'codex-home')
  for (const d of [join(root, 'src'), data, home]) mkdirSync(d, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  const transcript = join(base, 'rollout.jsonl')
  writeFileSync(transcript, `${JSON.stringify({ timestamp: '2026-01-02T03:04:05.000Z', type: 'session_meta', payload: { id: 'test', cwd: root } })}\n`)
  return {
    root, data, home, transcript, session: 's-test-1', env: {}, git,
    at(used) {
      const resets = Math.floor(Date.now() / 1000) + RESETS_IN_S
      const rateLimits = { limit_id: 'codex', primary: { used_percent: used, window_minutes: 300, resets_at: resets }, secondary: null }
      writeFileSync(transcript, `${JSON.stringify({ timestamp: '2026-01-02T03:05:00.000Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rateLimits } })}\n`)
    },
  }
}

// Sends one event (session id, cwd, transcript and turn filled in) and returns the parsed reply.
// Fails unless the hook exits 0 and prints exactly one JSON object.
export async function run(event: object, w: World, stdin?: string): Promise<any> {
  const full = { session_id: w.session, transcript_path: w.transcript, cwd: w.root, turn_id: 'turn-1', ...event }
  const env: Record<string, string | undefined> = { ...process.env, PLUGIN_DATA: w.data, CODEX_HOME: w.home, AUTO_PAUSE_SIMULATE_PERCENT_LEFT: undefined, ...w.env }
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  const child = spawn(process.execPath, [HOOK], { cwd: w.root, env: env as Record<string, string> })
  let out = ''
  let err = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { err += d })
  child.stdin.end(stdin ?? JSON.stringify(full))
  const code = await new Promise<number | null>(done => child.on('close', done))
  assert.equal(code, 0, `hook exited ${code}: ${err}`)
  const lines = out.trim().split('\n')
  assert.equal(lines.length, 1, `expected one line of JSON, got: ${out}`)
  const parsed = JSON.parse(lines[0]!)
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `expected a JSON object, got: ${out}`)
  return parsed
}

export const ctx = (r: any): string => r?.hookSpecificOutput?.additionalContext ?? ''
export const denied = (r: any): boolean => r?.hookSpecificOutput?.permissionDecision === 'deny'
export const prompt = (w: World, text: string) => run({ hook_event_name: 'UserPromptSubmit', prompt: text }, w)
export const pre = (w: World, tool_name: string, tool_input: object) => run({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'call-1' }, w)
export const post = (w: World, tool_name: string, tool_input: object, tool_response: unknown = '') =>
  run({ hook_event_name: 'PostToolUse', tool_name, tool_input, tool_response, tool_use_id: 'call-1' }, w)
export const stop = (w: World, active = false) => run({ hook_event_name: 'Stop', stop_hook_active: active, last_assistant_message: 'done' }, w)
export const addFile = (path: string, body = 'x') => `*** Begin Patch\n*** Add File: ${path}\n${body.split('\n').map(l => `+${l}`).join('\n')}\n*** End Patch\n`
