---
name: rift-review
description: Score the current change with Rift in a separate subagent, which returns a merge verdict, eval scores with their trend across runs, and what a human still needs to look at. Use when the user asks to review their work, review a change, review staged or working changes, a commit or a branch comparison, asks whether something is ready to merge, or asks what changed since the last review.
---

# Rift review

Run the review in a **subagent**, not in this conversation. The subagent scores the change against this repository's evals and returns a verdict; this session only relays its report. Keep your own context free of the diff.

Rift answers one question: can this be merged with confidence, and where does a human still need to look. The answer is a verdict backed by scores, not a list of hunks.

## Pick the target

From what the user said, choose one selection. Default to `worktree` when they just say "review this".

| User says | `kind` | Extra arguments |
| --- | --- | --- |
| review this, my changes, the working tree | `worktree` | `includeUntracked: true` if they mention new or untracked files |
| what I'm about to commit, staged, the index | `staged` | |
| this commit, the last commit, HEAD | `commit` | `revision`, and `parent` for a merge |
| this branch, against main, my PR | `compare` | `base`, `head`, `direct: true` only if they say direct |

The checkout `directory` is the absolute path of the repository the user is working in. Pass the repository root unless they name another path.

## Launch the subagent

Spawn one subagent with the Task/Agent tool. Pass it the brief in `references/reviewer.md` **verbatim**, then append a `## This review` section naming the `directory`, the `kind`, and any extra arguments. Do not paraphrase the brief and do not add review criteria of your own.

If the Rift MCP tools are unavailable to the subagent, it falls back to the CLI, which is described in its brief. Nothing here requires a running daemon; Rift starts one on demand.

## Relay the report

The subagent returns a short report. Pass it on with no diff and no re-derivation:

1. The verdict, in its own line. Ready to merge, or a human is required and why.
2. The eval scores with their movement across runs.
3. What the reviewer examined and what it deliberately skipped.
4. The `rift open <review-id>` command for the evidence.

Then stop. Do not fix anything unless the user asks.

**When the verdict says a human is required**, the loop matters more than the first result. Offer to fix what the gates named and run the skill again. Scores that move and then settle across runs are the signal that the work is done; a single passing run is not. Say so when the scores have not settled.
