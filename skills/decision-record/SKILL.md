---
name: decision-record
description: Review a change as a record of decisions rather than a diff. Produces, for each decision in the change, who made it, why, what the behaviour was before and after, and whether the code does what the decision says. Use when the user asks to review their work, review a change, review staged or working changes, a commit or a branch, asks whether something is ready to merge, or asks what the agent decided on its own.
---

# Rift review

A diff tells you what the characters became. It does not tell you what was decided, who decided it, or why. When an agent writes most of the code, that is the part a person actually needs.

This skill produces a **decision record**: one entry per thing that was decided, each with its reason taken from the session that produced it, the behaviour before and after, and a judgement on whether the code matches the decision. The hunks sit under each decision, collapsed, so the implementation is reviewable too. The
record is an HTML page, because a tally, a before-and-after per decision and a diff under each
one are not something you read comfortably as plain text.

Run it in the **`rift-review:review`** agent, which ships with this plugin and holds the
whole brief.
The record is the deliverable; this session only relays the summary.

## 1. Pick the target

Default to `worktree` when the user just says "review this".

| User says | `--kind` | Extra |
| --- | --- | --- |
| review this, my changes | `worktree` | |
| staged, what I'm about to commit | `staged` | |
| this commit, the last commit | `commit` | `--rev HEAD` |
| this branch, against main, my PR | `compare` | `--base main --head HEAD` |

## 2. What the collector gives the reviewer

You do not run it; the agent does, and it carries the command. It reads the diff from Git and
the prompts and reasoning from the local Claude Code transcripts, and writes nothing into the
code under review. What it produces:

- `change` — the files, each with `hunks` carrying an `id` and the patch text. A hunk with `omitted: "credential"` was withheld because it carries a secret; a file with `omitted` set was withheld by path.
- `turns` — one per prompt, in order. Each has the `prompt` verbatim and `steps`, where every step is an edit with the `reasoning` the agent gave at that moment and the `files` it touched.
- `unexplainedFiles` — files no session turn accounts for.
- `warnings` — no transcript means no reasons are available, and the record must say so rather than invent them.

Shell edits count: a step is recorded when a `Bash` command writes a changed file, because
agents routinely edit through `sed` or a patch script. Commands that only read a file are
ignored, so a `grep` or a test run never becomes a decision's reason.

It runs on either Bun or Node 22.18 and later, which strip the types natively. There is nothing
to build and nothing to install.

## 3. Compose the record

Start the **`rift-review:review`** agent and tell it which `--kind` to collect, and the `--rev`, or
`--base` and `--head`, if that kind needs them. It carries the whole brief, so give it the target
and nothing else: do not restate the brief, summarise it, or add criteria of your own.

## 4. Write it and report

The agent writes `.rift/reviews/<branch>/<timestamp>/record.html`, the page a person actually
reads, with the evidence and the judgement beside it as JSON. Each run gets its own directory,
so an earlier review is never written over. It returns a short summary. Relay:

1. One line on what the change decides.
2. The tally: the size of the change, decisions, how many the user made, how many the agent
   made alone, how many have no recorded reason, how many where the code diverges, and the
   findings by priority.
3. Every P1 finding, and the one or two decisions a person must look at.
4. The path to the record, and that it opens in a browser. Mention earlier runs if there are any.

Then stop. Do not fix anything unless asked.

Suggest adding `.rift/` to `.gitignore` the first time, unless the user wants the record committed alongside the change. Committing it is a reasonable choice: it puts the why in the history.
