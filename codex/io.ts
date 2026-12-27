import { execFile } from 'node:child_process'
import { access, lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Io, Stat } from '../core/io.ts'
import { readJson, withLock, writeAtomic } from './store.ts'

// The engine's view of the outside world for one Codex hook process. Relative paths are taken from cwd.
// notify collects messages in `notices`; the hook prints them in its one JSON reply.
// The shared store ('calibration', `last:<root>`) is one JSON file in dataDir, changed under its lock.

const GIT_TIMEOUT_MS = 5000

// fsmonitor=false: a repo's core.fsmonitor would run a program on status.
function runGit(bin: string, args: string[], cwd: string): Promise<{ ok: boolean; out: string; missing: boolean }> {
  return new Promise(done =>
    execFile(bin, ['-c', 'core.fsmonitor=false', ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
      done({ ok: !err, out: String(stdout), missing: (err as { code?: unknown } | null)?.code === 'ENOENT' })))
}

const kindOf = (s: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }) =>
  s.isFile() ? 'file' : s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'link' : 'other'

export function nodeIo(cwd: string, dataDir: string, notices: string[]): Io {
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p))
  const storeFile = join(dataDir, 'store.json')
  const loadStore = (): Record<string, unknown> => {
    const v = readJson(storeFile)
    if (v === undefined) return {}
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`auto-pause store ${storeFile} must hold a JSON object; delete it to start over`)
    return v as Record<string, unknown>
  }
  return {
    // Hooks may run without PATH, so fall back to the system git when git is not found.
    git: async args => {
      for (const bin of ['git', '/usr/bin/git']) {
        const r = await runGit(bin, args, cwd)
        if (!r.missing) return r.ok ? r.out.trim() : ''
      }
      return ''
    },
    exists: p => access(abs(p)).then(() => true, () => false),
    read: p => readFile(abs(p), 'utf8').catch(() => undefined),
    write: async (p, text) => {
      try {
        await mkdir(dirname(abs(p)), { recursive: true })
        await writeFile(abs(p), text)
        return true
      } catch {
        return false
      }
    },
    // Without resolve: the path itself (a link is not followed). With resolve: what it leads to, and its real path;
    // a link that leads nowhere is undefined.
    stat: async (p, res) => {
      try {
        const own = await lstat(abs(p))
        const isLink = own.isSymbolicLink()
        if (!res) return { kind: kindOf(own), isLink, realPath: undefined } satisfies Stat
        const to = await stat(abs(p))
        return { kind: kindOf(to), isLink, realPath: await realpath(abs(p)) } satisfies Stat
      } catch {
        return undefined
      }
    },
    get: async k => loadStore()[k], // files are replaced whole, so a read needs no lock
    set: async (k, v) => {
      await withLock(storeFile, async () => {
        const all = loadStore()
        all[k] = v
        writeAtomic(storeFile, `${JSON.stringify(all)}\n`)
      })
    },
    now: async () => Date.now(),
    notify: async m => { notices.push(m) },
  }
}
