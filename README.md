# auto-pause

> [!IMPORTANT]
> **This plugin was written entirely by AI.** All of its code, tests and documentation were written by Claude (Anthropic's AI) in Claude Code. I am not a programmer. What I did:
>
> - Came up with the idea on my own, before I knew any similar plugins existed.
> - Gathered the outside research on similar plugins that shaped the design.
> - Decided what the plugin should do, reviewed the work, and edited this README.

Claude has two usage limits: one resets every 5 hours, the other every week. When you get close to one, this plugin makes Claude stop at a good moment and save a note (Claude calls it a "handoff") about where it left off, and give you a resume prompt to copy. After the limit resets, you paste the resume prompt into a new chat session and Claude carries on.

## How this plugin helps

- You don't lose work halfway. Without it, Claude can hit the limit in the middle of a change and leave files half-edited, with no record of what it was doing.
- A fresh chat uses less of your new limit. Claude's short-term memory of a chat (the "cache") runs out after an hour, so continuing the old chat after the reset makes it re-read the whole conversation at full price. A short note is much smaller.
- The new chat starts from the right place, because the note is checked against your actual files.
- You can pick a different model for the new chat, such as a cheaper one. Next to the resume prompt, Claude suggests a model and effort for what is left, such as "Next session: Sonnet - medium". The note is a plain text file any model can read. Switching models in the old chat would make the new model re-read the whole conversation at full price.

The cost: Claude spends part of your last 4% writing the note, and you paste the resume prompt yourself.

## How it's different

Many plugins warn you about usage, and some write a handoff note. auto-pause is the only one we found that locks Claude's tools until a checked note exists.

|  | **auto-pause** | [redline](https://github.com/sankalpgunturi/redline) | [handoff-now](https://github.com/talal-ai/handoff-now) | [claude-auto-handoff](https://github.com/alexknowshtml/claude-auto-handoff) | [agent-usage-guard](https://github.com/rbartoli/agent-usage-guard) | [Agent Layer's Usage Guard](https://github.com/agent-layer-mcp/usage-guard) | [claude-usage-guard](https://github.com/gokhanarkan/claude-usage-guard) | [MohammadMD1383's usage-guard](https://github.com/MohammadMD1383/claude-plugins) | [claude-limit-guard](https://github.com/funhunter7/claude-limit-guard) | [agent-limit-retry](https://github.com/error0702/agent-limit-retry) |
|---|---|---|---|---|---|---|---|---|---|---|
| Reads your real plan usage | Yes, 5-hour and weekly | Yes | 5-hour only | No, chat length | Yes | Yes (unofficial source in Desktop) | Yes | Yes | Yes | Yes |
| Locks Claude's tools | Yes | Yes | Risky edits only | Yes | Helpers and big requests only | Yes | Optional (default waits for the reset) | New helpers only | No | No, one reminder |
| Writes a note | Yes | Summary only | Yes | Yes | No | Usage handover and a chat summary | No | Yes | Yes | Yes |
| Checks the note before unlocking | Yes | No | No | No | No | No | No | No | No | No |
| Desktop app | Yes | Not shown | Yes | Not shown | Yes | Yes | Not shown | Not shown | Not shown | Not shown |

"Not shown" means we found no sign of it, not that it's missing. Based on each project's own description and the code we read in October 2026; they may have changed since.

auto-pause's check is strict: the note must point to the current version of your project, list every file you changed, and contain no passwords or keys. It also copies your last few messages and Claude's todo list into the note word for word, and if Claude runs out first, the plugin writes a basic note by itself. When you resume, the plugin compares the note with your project and tells Claude what changed in between.

The full comparison is in [docs/competitor-review.md](docs/competitor-review.md).

Version 0.3.0. Still being tested. Codex support is new and untested on a live Codex. See [CHANGELOG.md](CHANGELOG.md).

## What you need

- Claude Code 2.1.299 or newer. It works in the Code tab of the Claude Desktop app, in the Terminal, and in VS Code.
- A Claude Pro or Max plan. On other plans (API keys, Team, Enterprise) the plugin can't see your usage, so it does nothing.

## Install

1. Open the Terminal app. On a Mac: press Cmd+Space, type "Terminal", press Return.
2. Paste this and press Return:

```bash
claude plugin marketplace add k45sle/Claude-auto-pause
```

3. Then this:

```bash
claude plugin install auto-pause@k45sle --scope user
```

4. Quit and reopen the Claude Desktop app.

If Terminal says `command not found: claude`, install Claude Code first ([setup guide](https://code.claude.com/docs/en/setup)), open a new Terminal window, and try again. If it says 8 options are not set, ignore it.

To check it works, type `/auto-pause-status` in a Claude Code chat. You should see `State: normal`. "No usage data yet" goes away once Claude has replied. If it never does, your plan doesn't share usage data. If the command doesn't show up, type `/reload-plugins` first.

## Change one Claude setting

Ask Claude in any chat: "Set autoContinueAtUsageLimit to false in my user settings."

Without this, Claude waits at the limit and then keeps going in the old chat, which uses up a lot of your fresh limit at once.

## What happens

- 7% left: nothing you can see. Claude is told to finish what it's doing and not start anything new.
- 4% left: Claude stops and saves the note in a `.handoffs` folder in your project. Its last message shows when your limit resets and a message to copy (the "resume prompt").
- For the weekly limit, the same happens at 3% and 2% left.

If you're in another app, you get the usual notification when Claude stops. If the limit hits before Claude finishes its note, the plugin writes a shorter one by itself.

## Pick up where you left off

1. After the reset, open a new chat in the same project folder.
2. Paste the resume prompt and press Return.

Lost it? Type `/auto-pause-status` in that project to see it again.

## Update

In the Terminal app:

```bash
claude plugin marketplace update k45sle
```

```bash
claude plugin update auto-pause@k45sle --scope user
```

Then quit and reopen the Desktop app. Chats that were already open need `/reload-plugins` typed in them.

## Settings

In the Terminal app, run `claude`, type `/plugin configure auto-pause@k45sle`, then restart the Desktop app. The Desktop app has no `/plugin` command, so there you can ask Claude instead: "In my user settings, set pluginConfigs auto-pause@k45sle options pause_at_percent_left to 5, as a number." Numbers must not have quotes around them: `"5"` stops the plugin from loading, and `/auto-pause-status` disappears. The two you're most likely to change:

- `pause_at_percent_left` (default 4): when Claude stops and saves its note.
- `warn_at_percent_left` (default 7): when Claude is told to wrap up. Keep it above the pause number.
- `context_handoff_at_percent` (default 0, off): also ask for a handoff when the chat gets long, for example 25 for a quarter of the context window. Claude writes the same checked note and, in the Desktop app, offers you the next session to start with one click.

The full list is in [docs/details.md](docs/details.md#all-settings).

## Uninstall

In the Terminal app:

```bash
claude plugin uninstall auto-pause@k45sle --scope user
```

```bash
claude plugin marketplace remove k45sle
```

Your notes stay. Delete the `.handoffs` folder in a project if you don't want them.

## Codex

> [!WARNING]
> **Untested on a live Codex.** The Codex part is built from OpenAI's documentation and tested with sample hook inputs only. [docs/codex-live-checklist.md](docs/codex-live-checklist.md) lists what still has to be checked.

The same plugin also works in Codex: the same warning, pause, lock and checked note, in the same `.handoffs` folder. A note written in Codex can be resumed in Claude, and the other way round. The differences are in [docs/details.md](docs/details.md#claude-and-codex).

You need Node 22.18 or newer (on Node 23, 23.6 or newer). Type `node --version` in the Terminal app to check.

### Install in Codex

Codex support is in the fork [JohnLKramer/agent-auto-pause](https://github.com/JohnLKramer/agent-auto-pause). `k45sle/Claude-auto-pause`, named in the Claude install above, does not have it yet. Codex fetches the plugin from git itself:

```bash
codex plugin marketplace add JohnLKramer/agent-auto-pause --ref claude/codex-support
```

```bash
codex plugin add auto-pause@k45sle
```

`--ref claude/codex-support` picks the branch that has Codex support. Once it is merged into the fork's default branch, leave `--ref` out. Instead of the second command you can type `/plugins` in Codex and install auto-pause from there (per OpenAI's docs; not yet checked here).

Then trust the hooks. Codex runs no plugin hooks until you do. In the Codex CLI, type `/hooks`; in the Codex desktop app, use "Review hooks" or Settings > Hooks (these names come from OpenAI's docs and are not yet checked here). A new session shows "auto-pause active". If it doesn't, the hooks are not trusted and nothing is protected.

To update:

```bash
codex plugin marketplace upgrade k45sle
```

This fetches the branch again and refreshes the installed copy; you don't need to run `codex plugin add` again. Then check the hooks are still trusted (`/hooks`, or Settings > Hooks): Codex may ask again after an update.

### Use in Codex

Codex has no plugin commands, so type these as a whole message (upper or lower case). auto-pause answers them itself; they are not sent to the model.

- `auto-pause status`: the state, the latest resume prompt for this folder, and past pauses.
- `auto-pause release`: unblock the tools by hand. Only you can do this, not Codex.

Codex reads its usage from its own session log. If the log has no usage figures (an API key, or a format Codex changed), Codex shows "auto-pause is inactive" once after a reply, and auto-pause does nothing in that session.

### Settings in Codex

Codex has no plugin settings, so put them in `auto-pause.json` in your Codex folder (`~/.codex`, or `$CODEX_HOME` if you set it). It takes the same names as the Claude settings, numbers without quotes:

```json
{ "pause_at_percent_left": 5, "handoff_dir": ".handoffs" }
```

If you use both tools, keep `handoff_dir` the same in both. Each tool looks in that folder to tell you about a newer note, so with two folders it misses the other tool's notes. `context_handoff_at_percent` does nothing in Codex.

## Good to know

- The plugin can't stop Claude in the middle of a reply. It steps in between actions.
- Notes are checked for passwords and keys, but the check can miss some. Read a note before sharing it.
- The plugin never updates itself. New versions arrive only when you run the update commands.

How it works, every setting, and the security details: [docs/details.md](docs/details.md).

## Credits

The patterns that spot passwords and keys in a note are adapted from [handoff-now](https://github.com/talal-ai/handoff-now) (Apache 2.0). That is the only code taken from another project.

Some ideas came from other plugins, written here as our own code: [handoff-now](https://github.com/talal-ai/handoff-now), [agent-usage-guard](https://github.com/rbartoli/agent-usage-guard), [claude-auto-handoff](https://github.com/alexknowshtml/claude-auto-handoff), [handoff-guard](https://github.com/angkaworn-dotcom/handoff-guard), [MohammadMD1383's usage-guard](https://github.com/MohammadMD1383/claude-plugins), [Agent Layer's Usage Guard](https://github.com/agent-layer-mcp/usage-guard) and [claude-limit-guard](https://github.com/funhunter7/claude-limit-guard). [NOTICE](NOTICE) says which idea came from where.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
