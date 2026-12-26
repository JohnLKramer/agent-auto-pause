import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..', '..')
const read = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'))

const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStart', 'PostModelRequest']

test('the Codex manifest matches the Claude one and points at its own hooks', () => {
  const codex = read('.codex-plugin/plugin.json')
  const claude = read('.claude-plugin/plugin.json')
  assert.equal(codex.name, 'auto-pause')
  assert.equal(codex.version, claude.version)
  assert.equal(codex.skills, './skills/')
  assert.equal(codex.hooks, './codex/hooks.json')
  assert.notEqual(codex.hooks.replace(/^\.\//, ''), 'hooks/hooks.json')
  assert.ok(existsSync(join(root, codex.hooks)))
  assert.ok(existsSync(join(root, codex.skills)))
})

test('Codex hooks run hook.mjs for exactly the eight events, no matchers', () => {
  const { hooks } = read('codex/hooks.json')
  assert.deepEqual(Object.keys(hooks), events)
  for (const e of events) {
    assert.deepEqual(hooks[e], [{ hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/codex/hook.mjs"', timeout: 30 }] }], e)
  }
  assert.ok(existsSync(join(root, 'codex', 'hook.mjs')))
})

test('the Codex marketplace lists auto-pause from the repo root', () => {
  const m = read('.agents/plugins/marketplace.json')
  assert.equal(m.name, 'k45sle')
  assert.deepEqual(m.plugins, [
    {
      name: 'auto-pause',
      source: { source: 'local', path: './' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ])
})

test('hook.mjs runs main.ts only on a Node that strips types by default', async () => {
  const { nodeOk } = await import('../../codex/node.mjs')
  for (const v of ['22.18.0', '22.20.1', '23.6.0', '23.11.0', '24.0.0', '25.2.1']) assert.equal(nodeOk(v), true, v)
  for (const v of ['20.19.0', '22.6.0', '22.17.9', '23.0.0', '23.5.0']) assert.equal(nodeOk(v), false, v)
})
