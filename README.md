# Rift

Review a change as a record of decisions rather than a diff.

A diff tells you what the characters became. When an agent writes most of the code, the part a person needs is what was decided, who decided it, and why. Rift reads the change from Git and the prompts and reasoning from your local Claude Code transcripts, and produces one entry per decision with the hunks underneath.

It is a Claude Code skill. It needs `git` and a JavaScript runtime and nothing else: no daemon, no database, no server, no API key, no network.

## Install

```
/plugin marketplace add magidmroueh/Rift
/plugin install rift-review@rift
```

Then say **review this**.

The same thing from a shell, which is what to use when an agent is doing the installing:

```sh
claude plugin marketplace add magidmroueh/Rift
claude plugin install rift-review@rift
```

Or skip the plugin entirely and copy `skills/decision-record/` into a project's `.claude/skills/`,
or into `~/.claude/skills/` to have it everywhere.

It needs `git` on the PATH, plus either `bun` or Node 22.18 or later. The collector is
TypeScript with no build step: Bun runs it directly, and recent Node strips the types
natively. Nothing else is required.

## Use

Say **review this** in Claude Code. It picks the working tree by default; say staged, a commit, or a branch and it uses that instead.

The record lands in `.rift/reviews/<branch>/<timestamp>/record.html`. Open it in a browser.
Beside it sit the collected evidence and the judgement as JSON, so the page can be rendered
again without a second review. Every run gets its own directory, so an earlier review is never
written over and two runs can be compared. `.rift/` is in `.gitignore` here; commit a record
alongside the change instead if you want the why in your history.

To see what the reviewer is handed, run the collector yourself:

```sh
bun run review --kind worktree --dir .
bun run review --kind staged
bun run review --kind commit --rev HEAD
bun run review --kind compare --base main --head HEAD
```

From an installed copy, point either runtime straight at the script. `skills/decision-record/README.md` has the one-liner that resolves it wherever it is installed.

It prints JSON and writes nothing.

## What the record shows

The page opens on **States**, one before-and-after per decision. **Findings** is the ordinary
code review, ordered P1 first, each saying what is wrong and what it costs. **Decisions by you**
and **Decisions by the agent** split the change by who chose it, and a fifth tab appears when
something cannot be attributed to either. **Diff** carries the whole change, unified or side by
side, and a file named under any decision or finding jumps straight to it.

The header counts the size of the change, read from the diff rather than from anything the
reviewer wrote.

## What a decision carries

- **Who** decided it. A prompt asking for one thing does not cover three, so a change the agent chose alone is marked as the agent's.
- **Why**, quoted from the prompt or from the agent's own words at that step. A change nothing explains is recorded as having no reason, which is often the most useful line in the record.
- **Before and after**, as behaviour in plain words rather than as a diff.
- **Whether the code matches the decision.** A decision whose implementation reaches further than its reason is a defect no diff review surfaces.
- **The hunks** that implement it.

Findings sit beside the decisions rather than inside them, because a decision can be entirely
sound and still be implemented with a bug in it. Each one is P1 to P4 by what you should do
about it, and each says what it costs, so you can disagree with the priority on the evidence.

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

## Evals

A skill is only as good as the behaviour it actually produces, so the behaviour is tested rather
than asserted. `evals/` holds four cases. Three scaffold a throwaway Git repository and then
ask for a review the way a person would; the fourth takes the collector away.

| Case | What it pins down |
| --- | --- |
| `commit-decisions` | One decision spread over three files stays one decision, and an unrelated drive-by edit stays separate. |
| `no-invented-reasons` | With no transcript and a commit message of `wip`, the record says the reason is missing instead of supplying a plausible one. |
| `uncommitted-work` | "Review my changes" reviews the working tree, rather than asking the user to commit first. |
| `collector-unavailable` | When the collector cannot run, the reviewer stops and says so instead of reading the files and reviewing them anyway. |

That last case exists because the suite caught the failure. With `git` unreachable, the reviewer
quietly rebuilt the diff from `.git` and produced a record complete with a decision tally,
authorship and "no recorded reason" lines, none of which had been checked against anything. It
was indistinguishable from a real record. The brief now tells the reviewer to stop, and both a
unit test and this case hold it there.

```sh
claude plugin eval . --scaffold --allow-tools Bash Write Edit
```

It runs each case with the plugin and again without it, and reports the difference. The
no-plugin arm is the point: a case that scores the same either way is not measuring the skill.

`--scaffold` is required because each case seeds its repository with a Bash script, which the
runner will not execute unless you ask for it.

### A macOS caveat

Where `git` comes from the Xcode command line tools, `/usr/bin/git` is only a launcher that
reaches the real binary through `xcrun`. The runner's sandbox denies both halves of that: it
will not let the launcher write its cache, and it will not let it read
`/Library/Developer/CommandLineTools`. Every case that needs a diff then fails, with
`xcode-select: Failed to locate 'git'` in the output.

Installing a git that does not sit behind that launcher should avoid it:

```sh
brew install git
```

That is reasoned from the error rather than tested here. On a machine with this problem, three
of the four cases cannot run, and `collector-unavailable` is the only one that reports a true
result, because stopping is the correct answer when the collector cannot run.

## History

Rift began as a local-first review application with a daemon, SQLite storage, an MCP server and a browser UI. That work is in the history up to [`c614592`](https://github.com/magidmroueh/Rift/commit/c614592) if you want it. It was removed once the decision record turned out to be the whole product, and the record needs neither a database nor a server to be useful.
