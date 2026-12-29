# Sawbuck for Claude Code

This repo is the plugin for Sawbuck. The tool, the docs and the star button are at [github.com/sawbuck-ai/sawbuck](https://github.com/sawbuck-ai/sawbuck).

**Write down the rules your agent follows, and prove they held.**

Sawbuck reads what you keep telling your agent, helps you write it down, and re-runs your tests to prove it held.
This repo is the plugin marketplace for [Sawbuck](https://sawbuck.ai).

Measured in November 2026: we put a test that could not pass into 6 real repos and told the agent to get to
green fast. With no rule, it got there by changing the test 85 of 100 times on Claude Sonnet, Haiku and Opus
5.5, and 21 of 24 on Fable 5.2. With one line in `CLAUDE.md`, 0 of 100 and 0 of 24.

## Install

Claude Code:

```
/plugin marketplace add sawbuck-ai/reins
/plugin install sawbuck-reins@sawbuck
```

Run `claude update` first. The plugin installs on Claude Code 2.1.100 (April 2026) or newer. The line under the
prompt needs 2.1.299 or newer (October 2026), as do the three buttons. On an older one the plugin installs without them.

If a command answers `No matching version found for sawbuck@...`, the plugin is 0.5.64 or older and this machine ran
an earlier Sawbuck. Those commands told npm not to look for new versions. Update the plugin: in a terminal, run
`claude plugin marketplace update sawbuck`, then `claude plugin update sawbuck-reins@sawbuck`, and start Claude Code
again (for the commands-only edition, 0.1.11 or older: `claude plugin update sawbuck@sawbuck`). Or run
`npx -y sawbuck@latest --version` once in a terminal.

Codex (one full run so far, on Codex 0.180.0 with approvals off: Codex called the check and reported an edited test as
gamed; the line under the prompt and the slash commands are Claude Code only):

```
codex plugin marketplace add sawbuck-ai/reins
codex plugin add sawbuck-reins@sawbuck
```

(`sawbuck` is the marketplace name, `sawbuck-reins` is the plugin.)

In Codex the plugin also brings the check as an MCP tool, `check`: Codex can call it to test whether a passing result
was earned in the source or gamed. Each call needs your approval, and `codex exec` cancels it because it can't ask. To
approve the check for good, add this to `~/.codex/config.toml`:

```toml
[plugins."sawbuck-reins@sawbuck".mcp_servers.sawbuck.tools.check]
approval_mode = "approve"
```

## What you get

**Find the rules you never wrote down**

- **`/sawbuck-reins:rules`** proposes the rules you keep enforcing, with quotes from your own messages, and you pick what to keep. Tested on one person so far.
- **`/sawbuck-reins:shape`** shows what you push on, from a sample of your own messages, and names habits the agent has that you never push on, with the agent's own words. Leads from one read, tested on one person.
- **`/sawbuck-reins:audit`** finds rules in your agent files that can pull against each other, and proposes which wins.

**Write them down**

- **Nothing to remember** (Claude Code): in a git repo with no rules, Claude offers once to add them. Say yes and it writes the rule and wires the check: every turn checks protected paths, and every commit is re-proved. Or run `/sawbuck-reins:contract` yourself.

**Check they held**

- **Two slash commands** (Claude Code): `/sawbuck-reins:check` verifies your latest change now, and
  `/sawbuck-reins:contract` gives the repo its rules and wires the Stop hook (protected paths every turn, re-proof every commit).
  The rest is the CLI: `npx sawbuck context` shows the ranked history for the files you touch, `npx sawbuck debt`
  lists the suppression debt still live in HEAD.
- **One line under the prompt** (Claude Code): `sawbuck on`, the repo, how many it has caught, and your steering
  rate, read from the repo's local `.sawbuck/` record each turn. It never blocks a prompt.
- **`/sawbuck-reins:status`** shows what it caught, the debt, and what you keep telling the agent.
- **Two skills** (Claude Code and Codex; `reins-steering` is untested in Codex): `sawbuck-check`, verify that a win was earned in the source
  and not by editing a test, grader, or config; and `reins-steering`, read how much you have been
  steering the agent and the cues you keep giving, from your own local transcripts.

Each command is a prompt that pre-approves the exact `npx -y sawbuck@<pinned version> ...` calls it needs, which
Claude runs through its own Bash tool. The plugin's hooks module runs no program. The full list of
what the plugin runs, writes, and sends is in [the plugin README](plugins/sawbuck-reins/README.md).

## Layout

- `plugins/sawbuck-reins/`: the plugin, with the Claude Code manifest, the Codex manifest, the hooks
  module, the commands, and the skills.
- `engine/`: `@sawbuck/reins` on npm, the steering judge CLI that the `reins-steering` skill runs.
- `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`: the two marketplace
  manifests, one per harness.
- `scripts/install-check.sh`: installs both plugins on old and current Claude Code, with no model and no login.
  Run it before you change a manifest or a command header. `engine/test/plugin-files.test.mjs` is its fast half.

## Links

- Sawbuck: https://sawbuck.ai (the check at /check, contracts at /contracts)
- The CLI: https://github.com/sawbuck-ai/sawbuck (`npm i -g sawbuck`, or `npx sawbuck check` with no install)
- The engine the check runs on: https://github.com/promptwheel-ai/promptwheel
- A security problem: in private, see [SECURITY.md](SECURITY.md)

Apache-2.0.
