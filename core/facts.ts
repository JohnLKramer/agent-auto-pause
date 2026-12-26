import { flat } from './handoff.ts'
import { redact } from './secrets.ts'

// What an adapter reads from its session: the user's messages as sent, every path a file tool edited, and the plan as it stands.
export type RawFacts = { userTexts: string[]; editedPaths: string[]; todos: { content?: unknown; status?: unknown }[] }

// What the session itself shows, with no model call: the user's own last requests (so the next
// session works from their words, not a paraphrase), the files edited, and the todo list (Claude's
// own plan as it stood, not a paraphrase). Harness text that arrives as a user message (system
// reminders, command tags, hook feedback) is skipped.
export function sessionFacts(raw: RawFacts, dir: string, root: string) {
  // Redact before flattening: some secret patterns match only at the start of a line.
  // Pasted text is the user's own words: keep it, and drop only its wrapper tags (their ids are meant to stay hidden)
  // after the leading harness blocks (known tags only: a user's own <task> block stays).
  const asks = raw.userTexts.map(t => t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/^\s*(?:<(ide_[\w-]+|command-name|command-message|command-args|command-contents|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook|task-notification)[^>]*>[\s\S]*?<\/\1>\s*)+/, '').replace(/<\/?pasted_content\b[^>]*>/g, '').trim())
    .filter(t => t && !/^(?:[\w ]{0,30}:\s*)?AUTO-PAUSE[: ]/.test(t)).slice(-3).map(t => flat(redact(t)).slice(0, 400))
  const edited = [...new Set(raw.editedPaths)]
    .filter(f => !f.includes(`/${dir}/`)).map(f => (f.startsWith(`${root}/`) ? f.slice(root.length + 1) : f))
  const todos = raw.todos.slice(0, 20)
    .map(t => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[>]' : '[ ]'} ${flat(redact(String(t.content))).slice(0, 120)}`)
  return { asks, edited, todos }
}
