import type { Config } from './config.ts'
import { SECRETS } from './secrets.ts'

export const REQUIRED = ['Goal', 'Status', 'Next steps', 'Repo state']
// The mod appends this section after a handoff passes; validation ignores it.
export const FACTS = '## Session facts (added by auto-pause, read from the session)'
// One line in the appended section that the mod reads back when a later session opens the handoff.
export const SNAP = 'Snapshot (auto-pause compares this with the repo when the handoff is read):'
export type Snap = { head: string; diff: string; count: number; files: string[] }
// Not cryptography: a 53-bit fingerprint (cyrb53) that tells "same diff" from "different diff".
export const fingerprint = (s: string) => {
  let a = 0xdeadbeef, b = 0x41c6ce57
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677) }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16)
}
export const snapLine = (s: Snap) => `${SNAP} HEAD ${s.head} · diff ${s.diff} · files ${s.count} ${JSON.stringify(s.files)}`
// Only from the appended section, and only a well-formed line: the head goes into a git argument.
export const readSnap = (text: string): Snap | undefined => {
  const m = new RegExp(`^${esc(SNAP)} HEAD ([0-9a-f]{4,40}) · diff ([0-9a-f]{1,16}) · files (\\d+) (\\[.*\\])$`, 'm').exec(text.split(FACTS).slice(1).join(FACTS))
  if (!m) return
  try {
    const files: unknown = JSON.parse(m[4]!)
    return Array.isArray(files) && files.every(f => typeof f === 'string') ? { head: m[1]!, diff: m[2]!, count: Number(m[3]), files: files as string[] } : undefined
  } catch { return }
}
const MAX_DIRTY = 15 // more uncommitted files than this is a bulk change; don't demand each by name

export const flat = (s: string) => s.replace(/\s+/g, ' ').trim()
// Paths from `git status --porcelain` (always repo-relative), handoffs and renames' old names left out.
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// A path counts as named when it appears whole, or its file name does without a longer name around it (a.ts, not data.ts).
// When another changed file has the same name (index.ts, src/index.ts, test/index.ts) only the whole path counts, and
// not inside a longer one; `text` has the project root stripped so absolute mentions count too.
export const mentions = (text: string, f: string, dirty: string[] = []) => {
  const name = f.split('/').pop()!
  if (!dirty.some(o => o !== f && o.split('/').pop() === name)) return text.includes(f) || new RegExp(`(?:^|[^\\w.-])${esc(name)}(?![\\w-])`, 'm').test(text)
  return new RegExp(`(?:^|[^\\w./-])(?:\\./)?${esc(f)}(?![\\w-])`, 'm').test(text)
}
// With core.quotePath=false git quotes only names holding a quote, backslash or control character, C-style.
const unquote = (p: string) => /^".*"$/.test(p) ? p.slice(1, -1).replace(/\\(["\\tnr]|[0-7]{3})/g, (_, c: string) => ({ t: '\t', n: '\n', r: '\r' } as Record<string, string>)[c] ?? (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : c)) : p
export const dirtyPaths = (porcelain: string, dir: string) =>
  // git() trims output, so the first line may have lost its leading status space.
  porcelain.split('\n').map(l => l.replace(/^[ MADRCUT?!]{1,2} /, '')).filter(Boolean).map(l => unquote(l.split(' -> ').pop()!).replace(/\/$/, ''))
    .filter(f => f !== dir && !(f.startsWith(`${dir}/`) && f.endsWith('.md'))) // only handoffs: the folder may be one the user keeps files in

export function usage(label: string, used: number, resetsAt?: string) {
  return `${label} usage ${used}% used (${round(100 - used)}% left), ${resetsAt ? `resets ${stamp(new Date(resetsAt))}` : 'reset time unknown'}.`
}

// Same text as skills/writing-handoffs/scripts/facts.sh prints, so manual handoffs can be checked against it.
export function resumePrompt(root: string, path: string, inGit: boolean) {
  const check = inGit
    ? 'Check that `git status` and HEAD match its "Repo state" section (if not, tell the user before editing). Run the commands under "Verify" and each "check with" command under "Outside operations", and tell the user if a result differs from the recorded one, then start with Next step 1.'
    : 'Check its "Repo state" section. Run the commands under "Verify" and each "check with" command under "Outside operations", and tell the user if a result differs from the recorded one, then start with Next step 1.'
  return `Resume paused work in ${root}.\nRead ${path} first. It is your only context from the previous session.\n${check}\nRead only the files it points to unless you need more, and ask the user before doing anything outside its Goal.\nIf the user tells you something in this session that differs from the handoff, follow the user.`
}

// `want` is the resume prompt this file must carry: the notice's while pausing, else the one built for its own path
// (a prompt copied from an older handoff, or typed from memory, points the next session at the wrong file or skips the HEAD check).
export function validate(full: string, want: string, cfg: Config, headNow = '', dirty: string[] = [], p?: { head?: string }, root = '') {
  const problems: string[] = []
  const text = full.split(FACTS)[0]!
  const top = text.split('\n').slice(0, 25).join('\n')
  if (!flat(top).includes(flat(want)))
    problems.push(p ? 'Put the resume prompt from the AUTO-PAUSE notice verbatim in a ```text block at the top.' : `Put this resume prompt verbatim in a \`\`\`text block at the top:\n${want}`)
  for (const h of REQUIRED) if (!new RegExp(`^##\\s+${h}\\b`, 'mi').test(text)) problems.push(`Add the "## ${h}" section.`)
  // An empty heading reads as "nothing here" or "forgot"; the next session can't tell which.
  for (const m of text.matchAll(/^##[ \t]+([^\n]+)(?:\n|$)(?=\s*(?:^##\s|(?![\s\S])))/gm)) {
    const h = m[1]!.trim()
    problems.push(REQUIRED.some(r => h.startsWith(r)) ? `Fill the empty "## ${h}" section.` : `Fill or remove the empty "## ${h}" section.`)
  }
  const next = /^##\s+Next steps\b[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(text)
  if (next && !/^\s*(\d+\.|[-*])\s+\S/m.test(next[1] ?? '')) problems.push('"Next steps" needs at least one item.')
  const words = text.split(/\s+/).filter(Boolean).length
  if (words > cfg.words * 1.2) problems.push(`Cut it to about ${cfg.words} words (now ${words}).`)
  for (const block of text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm))
    if ((block[1] ?? '').split('\n').length - 1 > 15) { problems.push('Replace code blocks over 15 lines with path:line pointers.'); break }
  const repo = /^##\s+Repo state\b[^\n]*\n([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(text)
  // Either the commit at the pause or the current one (Claude may have committed during the grace calls).
  const heads = [p?.head, headNow].filter((h): h is string => !!h)
  if (heads.length && repo && !heads.some(h => (repo[1] ?? '').includes(h))) problems.push(`"## Repo state" must name HEAD ${headNow || heads[0]}, the commit this handoff was written at.`)
  // A file left out here is work the next session never hears about (often one edited during the grace calls).
  const missing = dirty.length <= MAX_DIRTY ? dirty.filter(f => !mentions(root ? text.split(`${root}/`).join('') : text, f, dirty)) : []
  if (missing.length) problems.push(`Name these uncommitted files and their state in "## Status" or "## Repo state": ${missing.join(', ')}.`)
  if (SECRETS.some(re => re.test(text))) problems.push('Remove the secret-looking string (key, token, password, or private key).')
  return problems
}

// The CLI keeps its plan with TodoWrite (whole list each call); the desktop app with update_plan, which sends the
// whole list once ({items}) and then only moves ({advance}, {done: [n], start: n}, 1-based), so replay those.
export type Todo = { content?: unknown; status?: unknown }
export function todoList(uses: { tool: string; input: Record<string, unknown> }[]): Todo[] {
  let plan: Todo[] = []
  for (const u of uses) {
    if (u.tool === 'TodoWrite' && Array.isArray(u.input.todos)) plan = u.input.todos as Todo[]
    else if (/(?:^|__)update_plan$/.test(u.tool)) {
      if (Array.isArray(u.input.items)) { plan = (u.input.items as Todo[]).map(t => ({ ...t })); continue }
      const set = (i: unknown, status: string) => { if (typeof i === 'number' && plan[i - 1]) plan[i - 1] = { ...plan[i - 1], status } }
      if (Array.isArray(u.input.done)) for (const i of u.input.done) set(i, 'completed')
      if (u.input.advance === true) {
        const cur = plan.findIndex(t => t.status === 'in_progress')
        if (cur >= 0) set(cur + 1, 'completed')
        const next = plan.findIndex((t, i) => i > cur && t.status === 'pending')
        if (next >= 0) set(next + 1, 'in_progress')
      }
      if (u.input.start !== undefined) set(u.input.start, 'in_progress')
    }
  }
  return plan
}

export function round(n: number) {
  return Math.round(n * 10) / 10
}

export function stamp(d: Date, sep = ' ') {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}${sep}${p(d.getHours())}${sep === 'T' ? '' : ':'}${p(d.getMinutes())}`
}
