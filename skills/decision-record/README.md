# rift-review

Review a change as a record of decisions rather than a diff.

A diff tells you what the characters became. When an agent writes most of the code, the part a person needs is what was decided, who decided it, and why. This skill reads the change from Git and the prompts and reasoning from the local Claude Code transcripts, and produces one entry per decision with the hunks underneath.

## Install

```
/plugin marketplace add magidmroueh/Rift
/plugin install rift-review@rift
```

The same thing from a shell, which is what to use when an agent is doing the installing:

```sh
claude plugin marketplace add magidmroueh/Rift
claude plugin install rift-review@rift
```

Or copy the directory yourself. For one project, put `decision-record/` in that repository's
`.claude/skills/`. For every project, put it in `~/.claude/skills/`:

```sh
mkdir -p ~/.claude/skills
cp -R /path/to/Rift/skills/decision-record ~/.claude/skills/
```

Either way, say **review this** in Claude Code from the project you want reviewed. It needs `git`
and either `bun` or Node 22.18 or later on the PATH, and nothing else: no daemon, no database,
no server, no API key, no build step.

## Use

Say "review this" in Claude Code. Or run the collector directly to see what it feeds the reviewer:

```sh
SCRIPTS=$(dirname "$(ls "${CLAUDE_PLUGIN_ROOT:-/nonexistent}/skills/decision-record/scripts/collect.ts" \
          skills/decision-record/scripts/collect.ts \
          .claude/skills/decision-record/scripts/collect.ts \
          ~/.claude/skills/decision-record/scripts/collect.ts 2>/dev/null | head -1)")
RUNTIME=$(command -v bun || command -v node)

"$RUNTIME" "$SCRIPTS/collect.ts" --kind worktree --dir .
"$RUNTIME" "$SCRIPTS/collect.ts" --kind staged
"$RUNTIME" "$SCRIPTS/collect.ts" --kind commit --rev HEAD
"$RUNTIME" "$SCRIPTS/collect.ts" --kind compare --base main --head HEAD
```

That resolves the scripts whether the skill sits in the project or in your home directory, and
runs them under whichever runtime you have. `render.ts` beside it turns a collector dump and a
decisions file into the HTML page. The collector is TypeScript with no build step: Bun runs it
directly, and Node 22.18 and later strip the types natively.

The record is written to `.rift/reviews/<branch>/<timestamp>/record.html`, which you open in a
browser. The evidence and the judgement sit beside it as JSON, so the page can be rendered
again without a second review, and each run gets its own directory so nothing is written over.
Add `.rift/` to `.gitignore`, or commit a record alongside the change to put the why in your
history.

## What the record contains

Each decision carries:

- **Who** decided it. A prompt asking for one thing does not cover three, so a change the agent chose on its own is marked as the agent's.
- **Why**, quoted from the prompt or from the agent's own words at that step. A decision nothing explains is recorded as having no reason, which is often the most useful line in the record.
- **Before and after**, as behaviour in plain words rather than as a diff.
- **Whether the code matches the decision.** A decision whose implementation goes further than its reason is a defect no diff review and no score surfaces.
- **The hunks** that implement it, behind a disclosure.

## How it finds the reasons

Claude Code writes a transcript per session under `~/.claude/projects/`. The collector matches the one for your checkout, walking up to the parent project so linked worktrees resolve. It groups entries into turns: one prompt, then each edit with the reason the agent gave at that moment.

Shell edits count. Agents routinely patch files with `sed` or a heredoc rather than the Edit tool, so a `Bash` command that *writes* a changed file is recorded as a step. Reading one is not an edit: `grep`, `cat`, `git diff` and a test run are ignored, because attributing a read to a turn files a decision under the wrong reason.

Sidechain entries are skipped, so a reviewer subagent's own work is not mistaken for a decision about the code.

## What it withholds

A hunk carrying a credential value is replaced by its header. Naming a credential is not enough: `password: string` stays readable, while a literal assigned to a credential-named field, a private key block, a provider token or a URL with inline credentials is withheld. Files at sensitive paths such as `.env` are withheld whole.

## Limits worth knowing

Without a transcript the record still works, but every decision reads as having no recorded reason. That is the honest result, not a failure.

Attribution is only as good as the transcript. An edit made outside the agent, by hand or by another tool, appears under no turn and is listed as unexplained.
