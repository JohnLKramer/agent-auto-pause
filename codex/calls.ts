import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isAbs, isPauseFile } from '../core/engine.ts'
import type { Session } from '../core/engine.ts'
import { inside } from '../core/repo.ts'
import { isSafeShell } from '../core/shell.ts'

// What a Codex tool call is to the gate. The gate is a safety control: anything not positively recognized is `other`.

export type Call = 'handoff' | 'agent' | 'rescue' | 'other'

const HEADER = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/
const FRAME = /^\*\*\* (?:Begin Patch|End Patch|End of File)$/

// Lines are trimmed, so an indented header still counts: naming too many files only makes the gate stricter.
function parsePatch(patch: string) {
  const paths: string[] = []
  let moves = false
  let unknown = false
  for (const raw of patch.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('***')) continue
    const m = HEADER.exec(line)
    if (m) {
      paths.push(m[2]!.trim())
      if (m[1] === 'Move to') moves = true
    } else if (!FRAME.test(line)) unknown = true
  }
  return { paths, moves, unknown }
}

// Every path an apply_patch touches: added, updated, deleted, and the targets of moves.
export function patchPaths(patch: string): string[] {
  return parsePatch(patch).paths
}

// The path with every existing part resolved through links (the rest may not exist yet).
export async function canon(p: string): Promise<string> {
  const rest: string[] = []
  for (let at = p; ; at = dirname(at)) {
    const real = await realpath(at).catch(() => undefined)
    if (real !== undefined) return join(real, ...rest.reverse())
    if (dirname(at) === at) return p
    rest.push(basename(at))
  }
}

// Is p, as Codex would write it from cwd, the pause's own file? Both readings must land on it: `..` taken as
// written (resolve) and `..` taken by the file system after links (a/link/.. is link's real parent). Each is compared
// once every link is followed, since Codex's cwd may reach the project through a link that git's root does not.
async function isPauseTarget(s: Session, p: string): Promise<boolean> {
  const want = s.state.pause?.path
  if (!want) return false
  const real = await canon(want)
  const raw = isAbs(p) ? p : `${s.cwd}/${p}`
  return (await canon(resolve(s.cwd, p))) === real && (await canonRaw(raw)) === real
}

// canon without normalizing `..` first: realpath of `a/link/..` follows the link, then goes up.
async function canonRaw(p: string): Promise<string> {
  const rest: string[] = []
  for (let at = p; ; ) {
    const real = await realpath(at).catch(() => undefined)
    if (real !== undefined) return resolve(real, ...rest.reverse())
    const cut = at.lastIndexOf('/')
    if (cut <= 0) return resolve(p)
    rest.push(at.slice(cut + 1))
    at = at.slice(0, cut)
  }
}

// A patch path as an absolute path. The pause's own file is returned as the exact pause path, however it was spelled.
export async function patchTarget(s: Session, p: string): Promise<string> {
  return (await isPauseTarget(s, p)) ? s.state.pause!.path : resolve(s.cwd, p)
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

async function isHandoffPatch(patch: string, s: Session) {
  const { paths, moves, unknown } = parsePatch(patch)
  if (!paths.length || moves || unknown) return false
  for (const p of paths) if (!(await isPauseTarget(s, p)) || !isPauseFile(s, s.state.pause!.path)) return false
  return true
}

// Paths for cat and sed: plain names only. No ~ (home), = (zsh's command lookup), globs, ^ or : (zsh patterns), or options.
const PATH = /^[\w./@%+,-]+$/

// `cat <paths>` or `sed -n N[,M]p <paths>` (the range may be in single quotes), every path a file inside the project once links are followed.
async function isPlainRead(cmd: string, base: string, root: string, s: Session) {
  const t = cmd.split(' ').filter(Boolean)
  let paths: string[]
  if (t[0] === 'cat') paths = t.slice(1)
  else if (t[0] === 'sed' && t[1] === '-n' && /^(?:\d+(?:,\d+)?p|'\d+(?:,\d+)?p')$/.test(t[2] ?? '')) paths = t.slice(3)
  else return false
  if (!paths.length || paths.some(p => p.startsWith('-') || !PATH.test(p))) return false
  for (const p of paths) if (!(await inside(s.io, resolve(base, p), root))) return false
  return true
}

async function isRescueShell(input: Record<string, unknown>, s: Session) {
  const { command, workdir } = input
  if (typeof command !== 'string' || /[\n\r]/.test(command)) return false
  const root = s.state.pause?.root ?? s.cwd
  let base = s.cwd
  if (workdir !== undefined && workdir !== null) {
    // Another folder's repo config could make git run a program, and relative paths would mean something else.
    if (typeof workdir !== 'string') return false
    base = resolve(s.cwd, workdir)
    const real = await canon(base)
    if (real !== (await canon(s.cwd)) && real !== (await canon(root))) return false
  }
  const cmd = command.trim()
  return isSafeShell(cmd, root) || isPlainRead(cmd, base, root, s)
}

export async function classify(toolName: unknown, toolInput: unknown, s: Session): Promise<Call> {
  const input = isObj(toolInput) ? toolInput : {}
  if (toolName === 'spawn_agent') return 'agent'
  if (toolName === 'update_plan') return 'rescue' // the plan the handoff and its session facts report
  if (toolName === 'apply_patch') return typeof input.command === 'string' && (await isHandoffPatch(input.command, s)) ? 'handoff' : 'other'
  if (toolName === 'Bash') return (await isRescueShell(input, s)) ? 'rescue' : 'other'
  return 'other'
}
