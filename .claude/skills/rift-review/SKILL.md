---
name: rift-review
description: Review the current change with Rift in a separate subagent, which records findings against the exact retained hunks and reports issues plus what changed since the last review. Use when the user asks to review their work, review a change, review staged or working changes, a commit or a branch comparison, or asks what changed since the last review.
---

# Rift review

Run the review in a **subagent**, not in this conversation. The subagent reads every retained hunk and writes findings; this session only relays its report. Keep your own context free of the diff.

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

1. Findings it recorded, highest severity first, each with file and line.
2. What changed since the previous review, when there was one.
3. The `rift open <review-id>` command for the evidence.

Then stop. Do not fix anything unless the user asks. If they ask you to fix a finding, make the change and offer to run the skill again, which marks the fixed finding stale and keeps the rest open.
