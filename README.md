# Rift

Review a change as a record of decisions rather than a diff.

A diff tells you what the characters became. When an agent writes most of the code, the part a person needs is what was decided, who decided it, and why. Rift reads the change from Git and the prompts and reasoning from your local Claude Code transcripts, and produces one entry per decision with the hunks underneath.

It is a Claude Code skill. It needs `git` and `bun` and nothing else: no daemon, no database, no server, no API key, no network.

## Install

```
/plugin install rift-review --marketplace magidmroueh/Rift
```

On Claude Code before 2.1.275, add the marketplace first:

```
/plugin marketplace add magidmroueh/Rift
/plugin install rift-review@rift
```

Or copy `skills/rift-review/` into a project's `.claude/skills/`, or into `~/.claude/skills/` to have it everywhere.

It needs `bun` and `git` on the PATH, and nothing else.

## Use

Say **review this** in Claude Code. It picks the working tree by default; say staged, a commit, or a branch and it uses that instead.

The record lands in `.rift/reviews/<branch>.md`. Add `.rift/` to `.gitignore`, or commit the record alongside the change to put the why into your history.

To see what the reviewer is handed, run the collector yourself:

```sh
bun run review --kind worktree --dir .
bun run review --kind staged
bun run review --kind commit --rev HEAD
bun run review --kind compare --base main --head HEAD
```

It prints JSON and writes nothing.

## What a decision carries

- **Who** decided it. A prompt asking for one thing does not cover three, so a change the agent chose alone is marked as the agent's.
- **Why**, quoted from the prompt or from the agent's own words at that step. A change nothing explains is recorded as having no reason, which is often the most useful line in the record.
- **Before and after**, as behaviour in plain words rather than as a diff.
- **Whether the code matches the decision.** A decision whose implementation reaches further than its reason is a defect no diff review surfaces.
- **The hunks** that implement it.

On a four-decision sample this found an authentication bypass an agent introduced while trying to improve availability, a lockout that never resets, and a cleanup method added to fix unbounded memory growth that nothing ever calls. None of the three are visible in a diff.

## How it finds the reasons

Claude Code writes a transcript per session under `~/.claude/projects/`. The collector matches the one for your checkout, walking up to the parent project so linked worktrees resolve, and groups entries into turns: one prompt, then each edit with the reason given at that moment.

Shell edits count. Agents routinely patch files with `sed` or a heredoc rather than the Edit tool, so a `Bash` command naming a changed file is recorded as a step. Subagent entries are skipped, so a reviewer's own work is never mistaken for a decision about the code.

A hunk carrying a credential value is replaced by its header, while code that merely names a credential stays readable. Files at sensitive paths such as `.env` are withheld whole.

## Limits

Without a transcript the record still works, but every decision reads as having no recorded reason. That is the honest result, not a failure.

The change is read live from Git, so the record describes the working tree as it was when the review ran. It is not a frozen artifact you can audit against later.

## Development

```sh
bun install
bun run typecheck
bun test
```

## History

Rift began as a local-first review application with a daemon, SQLite storage, an MCP server and a browser UI. That work is in the history up to [`c614592`](https://github.com/magidmroueh/Rift/commit/c614592) if you want it. It was removed once the decision record turned out to be the whole product, and the record needs neither a database nor a server to be useful.
