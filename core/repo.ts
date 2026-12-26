import { dirtyPaths, fingerprint, resumePrompt, stamp } from './handoff.ts'
import type { Snap } from './handoff.ts'
import type { Io } from './io.ts'
import type { Session } from './engine.ts'

const MAX_SNAP_FILES = 100
// The repo as git sees it now: commit, uncommitted paths, and a fingerprint of the tracked changes.
// Untracked files count by name only. --no-ext-diff/--no-textconv: a repo's config must not run a program.
export async function snapshot(io: Io, dir: string): Promise<Snap | undefined> {
  const head = await io.git(['rev-parse', '--short', 'HEAD'])
  if (!head) return
  const files = dirtyPaths(await io.git(['-c', 'core.quotePath=false', 'status', '--porcelain']), dir)
  return { head, diff: fingerprint(await io.git(['diff', '--no-ext-diff', '--no-textconv', 'HEAD'])), count: files.length, files: files.slice(0, MAX_SNAP_FILES) }
}

// The check the resume prompt asks the model to make, made by git instead: what moved since the handoff was written.
export async function resumeCheck(io: Io, dir: string, was: Snap, file: string, root: string): Promise<string> {
  const now = await snapshot(io, dir)
  if (!now) return `auto-pause resume check: ${file} was written at HEAD ${was.head}, but this folder has no git commit now. Tell the user before editing.`
  const changes: string[] = []
  const moved = !now.head.startsWith(was.head) && !was.head.startsWith(now.head)
  if (moved) {
    const behind = await io.git(['rev-list', '--count', `HEAD..${was.head}`])
    const ahead = await io.git(['rev-list', '--count', `${was.head}..HEAD`])
    changes.push(`HEAD was ${was.head}, is now ${now.head} (${behind === '0' ? `${ahead} commit${ahead === '1' ? '' : 's'} since: \`git log ${was.head}..HEAD\`` : behind ? 'the old commit is not an ancestor: another branch, a reset or a rebase' : 'the old commit is not in this repository'})`)
  }
  const list = (f: string[]) => `${f.slice(0, 12).join(', ')}${f.length > 12 ? `, +${f.length - 12} more` : ''}`
  if (was.count <= MAX_SNAP_FILES && now.count <= MAX_SNAP_FILES) {
    const gone = was.files.filter(f => !now.files.includes(f)), added = now.files.filter(f => !was.files.includes(f))
    if (gone.length) changes.push(`no longer uncommitted (committed, reverted or deleted): ${list(gone)}`)
    if (added.length) changes.push(`newly uncommitted: ${list(added)}`)
    if (!moved && !gone.length && !added.length && was.diff !== now.diff) changes.push('the same files are uncommitted, but their contents changed (`git diff`)')
  } else if (was.count !== now.count) changes.push(`${was.count} files were uncommitted, ${now.count} are now`)
  else if (!moved && was.diff !== now.diff) changes.push('the uncommitted contents changed (`git diff`)')
  // An older prompt pasted by mistake: the handoff folder holds a newer one, written by either tool.
  const newer = await newerHandoff(io, dir, file, root)
  if (newer) changes.push(`a newer handoff exists for this project: ${newer}. Ask the user which one to resume from`)
  return changes.length
    ? `auto-pause resume check: the project has CHANGED since this handoff was written:\n${changes.map(c => `- ${c}`).join('\n')}\nTell the user what changed before editing, and trust the repo over the handoff where they disagree.`
    : `auto-pause resume check: the repo matches this handoff's snapshot (HEAD ${now.head}, same uncommitted files and contents). Its "Repo state" is current.`
}

// The newest handoff in the folder that is newer than `file`, as an absolute path. Every adapter names handoffs
// `<YYYY-MM-DDTHHMM>-<tag>[-<session>][-facts][-N].md` (prepare, writeFallback), so the leading minute orders them
// whichever tool wrote them; the tag after it differs (auto-pause, context) and must not decide. Only a later minute
// counts: the file's own -facts duplicates carry its minute, so they are never named as newer.
// Handoffs are usually excluded from git, so untracked (-o lists ignored files too: no --exclude-standard); -c adds
// any the user committed.
async function newerHandoff(io: Io, dir: string, file: string, root: string): Promise<string | undefined> {
  const base = (p: string) => p.split('/').pop()!
  const minute = (name: string) => /^\d{4}-\d{2}-\d{2}T\d{4}(?=-)/.exec(name)?.[0]
  const at = minute(base(file))
  if (!at) return
  const listed = await io.git(['-c', 'core.quotePath=false', 'ls-files', '-c', '-o', '--full-name', '--', `:(top)${dir}/*.md`])
  let best: { name: string; path: string } | undefined
  for (const rel of listed.split('\n').map(l => l.trim()).filter(Boolean)) {
    const name = base(rel)
    const m = minute(name)
    // Only files directly in the folder: the pathspec's * also crosses `/`.
    if (rel !== `${dir}/${name}` || !m || m <= at) continue
    if (!best || name > best.name) best = { name, path: `${root}/${rel}` }
  }
  return best?.path
}

// stat without resolve sees a link even when it leads nowhere, which exists() would call absent.
export const taken = async (io: Io, p: string) => (await io.stat(p)) !== undefined
// Both paths resolved, every link followed: is p inside root?
export async function inside(io: Io, path: string, root: string): Promise<boolean> {
  const r = (await io.stat(root, true))?.realPath
  const x = (await io.stat(path, true))?.realPath
  if (r === undefined || x === undefined) return false
  // Windows: realPath may use `\`, and drive paths ignore case.
  const n = (s: string) => { const f = s.replace(/\\/g, '/'); return /^[A-Za-z]:/.test(f) ? f.toLowerCase() : f }
  return n(x).startsWith(`${n(r)}/`)
}

// Where a new handoff goes and what the notice tells Claude about the repo. `tag` names the trigger in the file name.
export async function prepare(s: Session, tag: string) {
  const { io, cfg } = s
  const top = await io.git(['rev-parse', '--show-toplevel'])
  const root = top || s.cwd
  const dir = `${root}/${cfg.dir}`
  // Two sessions pausing in the same minute must not pick the same name: add a short session tag.
  const id = s.id
  const sid = s.sessionTag ?? (id && id !== 'unknown' ? id.replace(/[^A-Za-z0-9]/g, '').slice(0, 6) : '')
  const base = `${dir}/${stamp(new Date(await io.now()), 'T')}-${tag}${sid ? `-${sid}` : ''}`
  let path = `${base}.md`
  for (let n = 2; await taken(io, path); n++) path = `${base}-${n}.md`
  let repo = 'not a git repository'
  let head: string | undefined
  let gitRisk = false
  if (top) {
    const branch = (await io.git(['branch', '--show-current'])) || '(detached)'
    head = (await io.git(['rev-parse', '--short', 'HEAD'])) || undefined
    // Repo-local config that makes read-only git run a program. Claude Code and the user's own shell already run
    // git status in such a repo, so only the auto-approval is withheld.
    gitRisk = (await io.git(['config', '--local', '--list'])).split('\n').some(l => {
      const [k = '', ...v] = l.split('=')
      return /^(?:diff\.external|diff\.[^.]+\.(?:command|textconv)|filter\.|gpg\.|log\.showsignature|include\.|includeif\.)/i.test(k) ||
        (/^core\.fsmonitor$/i.test(k) && !/^(?:true|false|yes|no|on|off|1|0|)$/i.test(v.join('=').trim()))
    })
    const files = (await io.git(['-c', 'core.quotePath=false', 'status', '--porcelain'])).split('\n').map(l => l.trim()).filter(Boolean)
    repo = `branch ${branch}${head ? ` · HEAD ${head} (copy it into "## Repo state")` : ''} · uncommitted: ${files.length ? files.slice(0, 12).join(', ') + (files.length > 12 ? `, +${files.length - 12} more` : '') : 'none'}`
    await excludeDir(io, cfg.dir, await io.git(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']), root)
  }
  // A handoff folder that resolves outside the project (a symlink shipped in the repo) is never auto-approved.
  // Stat without resolving sees a link even when it leads nowhere; such a folder counts as outside too.
  const outside = (await taken(io, dir)) && !(await inside(io, dir, root))
  return { root, path, repo, head, gitRisk, outside, inGit: !!top, prompt: resumePrompt(root, path, !!top) }
}

// Keep handoffs out of commits without touching tracked files.
async function excludeDir(io: Io, dir: string, exclude: string, root: string) {
  // Old git echoes the unknown --path-format flag back: accept only one clean line.
  if (!exclude || exclude.includes('\n') || exclude.startsWith('-')) return
  // Excluding a folder that holds tracked files would hide the user's new files there from git status.
  if (await io.git(['ls-files', '--', `:(top)${dir}`])) return // :(top): the session may sit in a subfolder
  const file = exclude.startsWith('/') ? exclude : `${root}/${exclude}`
  const line = `/${dir}/`
  // Never rewrite a file that exists but could not be read: that would drop the user's excludes.
  const text = (await io.exists(file)) ? await io.read(file) : ''
  if (text === undefined || text.split('\n').includes(line)) return
  await io.write(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`)
}
