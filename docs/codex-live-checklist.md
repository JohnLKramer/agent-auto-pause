# Codex live checklist

The Codex adapter is built from OpenAI's documentation and tested with sample hook inputs. These checks need a real Codex (and Claude) under Nimbalyst. Until they pass, the README calls Codex support untested.

Before you start: install the plugin in Codex (see the README), and trust its hooks (`/hooks` in the CLI, "Review hooks" or Settings > Hooks in the desktop app). These names come from OpenAI's docs; check 0 confirms them. Use a throwaway git project.

## 0. The plugin and hook screens exist as documented

- Do: in the Codex CLI, type `/plugins` and `/hooks`. In the Codex desktop app, look for a "Review hooks" prompt and for Settings > Hooks.
- Expect: `/plugins` lists auto-pause from `k45sle` and can install it; `/hooks` lists the auto-pause hooks and lets you trust them; the desktop app has "Review hooks" and Settings > Hooks. Record any name that differs and fix the README, this checklist and the CHANGELOG.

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

## 8. A real limit hit reaches PostModelRequest

auto-pause writes the facts-only handoff only when a failed request's `error` names the usage limit ("usage limit", `usage_limit_reached`). A bare 429 or "rate limit" is ignored, because `PostModelRequest` fires for every attempt and Codex retries those.

- Do: on a plan close to its 5-hour limit (or a free plan near its window), keep working until Codex refuses with the limit message. Note the exact text Codex shows.
- Expect: a `PostModelRequest` with `status: "failed"`, and "Facts-only handoff written" from auto-pause. Record the exact `error` string the hook received (log the hook input, or read the session log) and check it contains "usage limit" or `usage_limit_reached`. If it does not, the pattern in `codex/main.ts` (`LIMIT_ERROR`) must change.
- Also: if you see a transient 429 that Codex retries, expect no handoff from it.

## 9. A session started in a repo subfolder

- Do: start Codex in `src/` of the test project (not the repo root), then run check 4.
- Expect: the handoff path is `<repo root>/.handoffs/...`, and the `apply_patch` of the handoff passes the gate whether Codex spells it absolute or as `../.handoffs/<name>.md`. `cat ../<a project file>` runs; `cat` of a file outside the project is denied.

## 10. tool_input.command is one string

The gate reads a shell call's `tool_input.command` as one string, and `apply_patch`'s as the patch text. If Codex sends an array (`["bash", "-lc", "git status"]`), every shell read is denied while locked.

- Do: during check 4, log the PreToolUse hook input for a shell call and an `apply_patch`.
- Expect: `tool_input.command` is a single string in both, and the tool is named `Bash` and `apply_patch`.

## 11. The two marketplace files do not clash

The repo has `.claude-plugin/marketplace.json` (Claude) and `.agents/plugins/marketplace.json` (Codex), both named `k45sle`. The Codex CLI 0.177.1 picked `.agents/plugins/marketplace.json` when adding the marketplace from git.

- Do: install in the Codex desktop app (or under Nimbalyst) as well as the CLI, and in Claude Code from the same repo.
- Expect: Codex lists one `auto-pause` plugin from `k45sle` with the `.agents/plugins` manifest, and Claude installs as before. Neither reports a duplicate or malformed marketplace.
