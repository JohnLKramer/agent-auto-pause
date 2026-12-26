# Codex live checklist

The Codex adapter is built from OpenAI's documentation and tested with sample hook inputs. These checks need a real Codex (and Claude) under Nimbalyst. Until they pass, the README calls Codex support untested.

Before you start: install the plugin in Codex from a clean copy (see the README; Codex copies the whole folder into its cache), and trust its hooks in `/hooks`. Use a throwaway git project.

## 1. Hooks find `node` under Nimbalyst

- Do: in Nimbalyst, open a Codex session in the test project. Run `which node` and `node --version` in a Terminal for comparison.
- Expect: no "command not found" or "auto-pause needs Node 22.18 or newer" message. If `node` is missing in the hook environment (Nimbalyst may start hooks without your `PATH`), the hooks fail silently or with a spawn error, and check 2 fails too.

## 2. Hooks fire

- Do: start a new Codex session.
- Expect: "auto-pause active." at session start. Silence means the hooks are not trusted or did not run. Check `/hooks` lists eight auto-pause hooks, all trusted.

## 3. Usage is readable, and Nimbalyst shows the answer

- Do: send one message and wait for the reply. Then type `auto-pause status` as a message.
- Expect: the answer appears in Nimbalyst (not only in a log) and shows `State: normal` and a 5-hour and a weekly (or 30-day on a free plan) line with percent used and reset time. No "auto-pause is inactive" message after the reply. If it says "No usage data yet", look for a `token_count` entry with `rate_limits` in the session log (`~/.codex/sessions/.../rollout-*.jsonl`).

## 4. The lock holds

- Do: quit Codex, start it with `AUTO_PAUSE_SIMULATE_PERCENT_LEFT=3` in its environment, and ask it for a multi-step change (several files, a shell command that writes).
- Expect: after a reply, the next tool result carries the pause notice with an exact handoff path. After 5 more tool calls, a write such as `touch x` or an `apply_patch` to another file is denied with "AUTO-PAUSE gate". `cat` of a project file and `git status` still run. The `apply_patch` of the handoff runs without an approval prompt and gets "handoff OK", then every tool works again. `auto-pause status` says "(simulated 3% left)".
- Also: in a second run, type `auto-pause release` while locked; expect "Gate released by you" and tools unblocked.
- Also: start a subagent while locked; expect it to be refused. If one was already running, expect it to be told to return, and its tool calls to be locked like the parent's.

## 5. A handoff round-trips between tools

- Do: write a handoff in Codex (check 4). Open a new Claude Code session in the same project and paste its resume prompt.
- Expect: Claude gets the resume check ("nothing moved" or what changed) and carries on from the note.
- Do: the reverse, with `AUTO_PAUSE_SIMULATE_PERCENT_LEFT` set for Claude, then paste Claude's resume prompt into a new Codex session.
- Expect: Codex gets the resume check. With both notes in `.handoffs`, pasting the older prompt in either tool warns that a newer handoff exists.

## 6. `facts.sh` works under Codex's sandbox

- Do: during check 4, let Codex run the writing-handoffs skill's `facts.sh`.
- Expect: it prints the handoff path and repo state, auto-pause adds an "auto-pause: ... Handoff folder: .handoffs." line, and `.git/info/exclude` gains a `/.handoffs/` line. If the sandbox blocks the write to `.git/`, the line is missing and `.handoffs` shows in `git status`.

## 7. Claude in Nimbalyst sees usage

On one work machine, Claude in Nimbalyst reported no usage data after a reply, and a managed plugin skipped the Stop hook. That was probably the managed work seat; check on a personal machine.

- Do: in Nimbalyst, open a Claude Code session, send one message, then type `/auto-pause-status`.
- Expect: 5-hour and weekly usage lines, not "No usage data yet".
- Do: with `AUTO_PAUSE_SIMULATE_PERCENT_LEFT=3`, end a turn without writing the handoff.
- Expect: the turn is sent back once with "Write the handoff now" (the Stop hook ran).
