import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../core/config.ts'
import type { Config } from '../core/config.ts'

// Codex has no plugin settings, so auto-pause reads $CODEX_HOME/auto-pause.json, with the same keys as Claude's.
// A missing file means defaults. A file that is there but unreadable or not a JSON object throws naming the file;
// values out of range still fall back with a note, as in Claude.
export function loadSettings(codexHome: string): Config {
  const file = join(codexHome, 'auto-pause.json')
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as { code?: unknown }).code === 'ENOENT') return config({})
    throw new Error(`auto-pause settings ${file} could not be read: ${(e as Error).message}`)
  }
  let o: unknown
  try {
    o = JSON.parse(text)
  } catch (e) {
    throw new Error(`auto-pause settings ${file} is not valid JSON: ${(e as Error).message}`)
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`auto-pause settings ${file} must hold a JSON object, not ${JSON.stringify(o)}`)
  return config(o as Record<string, unknown>)
}
