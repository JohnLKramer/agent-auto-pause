// Read-only git: what the handoff's Repo state needs (handoff-now's rule). An allowlist, not a
// denylist: plain characters only (no quotes, braces, globs, $, pipes, redirects or line breaks),
// so a flag cannot be spelled around the check. `--output`, `--ext-diff` and `--textconv` (and their
// prefixes) would write files or run programs; `branch` only lists.
export const PLAIN = /^[\w ./:=@%+,~^-]+$/
export const isSafeGit = (cmd: string) => {
  if (!PLAIN.test(cmd)) return false
  const [bin, sub, ...args] = cmd.split(/\s+/)
  if (bin !== 'git') return false
  if (sub === 'branch') return args.every(a => ['--show-current', '-a', '-r', '-v', '-vv', '--list'].includes(a))
  // --no-index and -O read files outside the repo.
  // An absolute, ~ or .. path can lie outside the repo, where git silently does a no-index diff and prints any file.
  return ['status', 'diff', 'log', 'show', 'rev-parse'].includes(sub ?? '') && !args.some(a => /^--(?:out|ext|text|no-index)|^-O|^[/~]|(?:^|\/)\.\.(?:\/|$)/.test(a))
}
// Claude chains these (`cd <root> && git status && git diff`); each part must pass on its own.
// `cd` only into the project: another folder's .git/config could make `git status` run a program.
export const isSafeShell = (cmd: string, root?: string) => !/[\n\r]/.test(cmd) &&
  cmd.split(/\s*(?:&&|;)\s*/).every(p => {
    const cd = /^cd\s+(?:"([^"]*)"|'([^']*)'|(\S+))$/.exec(p)
    // Bash would expand $, backticks and \ inside "..." and end '...' at a quote, so a root with those is refused for that quoting.
    const quoted = !!root && (cd?.[1] !== undefined ? !/[$`"\\]/.test(root) : cd?.[2] !== undefined ? !root.includes("'") : PLAIN.test(root))
    return cd ? quoted && (cd[1] ?? cd[2] ?? cd[3])!.replace(/\/+$/, '') === root : isSafeGit(p)
  })
