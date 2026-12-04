# MAG-164 · Attributing hunks to an agent session

## Decision

Attribution answers one question per retained hunk: did the agent write these lines, did a person, or both. The answer comes from an approved local session source, never from watching the filesystem, and the source is opt-in per repository.

Migration v7 adds `session_sources`, `session_edits` and `session_edit_lines`, plus an attribution column on observations and an override table. Only a SHA-256 digest of each line the agent reported adding is retained. The line text, the surrounding conversation, prompts and tool output never enter the database. A record whose path holds credentials, such as `.env` or anything under `.ssh`, is skipped entirely rather than digested, and a path outside the checkout is skipped too. A re-import of the same path replaces that source's retained edits, so rotating a log cannot inflate the index.

Matching uses added lines only, because a context or deleted line is not evidence that anyone typed it. Each observation's added lines are digested and looked up against the digests the sessions reported for the same path key, which is the raw Git path bytes in Base64, the same key the frozen target uses. All lines matched means `agent`, none means `manual`, some means `mixed`. A hunk with no added lines, a file whose content was omitted, and a repository with no approved source are all `unknown`.

Attribution is computed when the review is prepared, alongside the identity and change marker, because that is where the artifact is already loaded. Importing a source therefore affects later reviews, not existing ones. Reviewing again picks it up.

An override is keyed by repository and observation identity rather than by review, so correcting a label follows the hunk into every later review the way a carried finding does, and it outlives the source it corrected. An override always wins over the computed value and says so.

## Journey and boundaries

```sh
rift session import ~/.claude/projects/<project>/<session>.jsonl --adapter claude-code
rift session list
rift review --worktree
rift session forget <source-id>
```

The `claude-code` adapter reads a transcript and keeps the added lines of its `Edit`, `Write` and `MultiEdit` tool uses. The `rift-v1` adapter reads one sanitized JSON object per line: `{"session":"...","at":1764800000000,"path":"src/a.ts","added":["..."]}`. Unrecognized lines are counted and reported as diagnostics, never fatal.

Import reads a path the caller names, so the session routes accept the CLI credential only. A browser session can never make the daemon read an arbitrary local file. Setting an override is a review mutation and uses the ordinary browser session with the daemon Origin.

In the browser each observation carries a badge, and selecting one shows its attribution with the contributing session, or the reason it is unattributed, and buttons to mark it agent, manual or mixed. `get_review` and `start_review` return the same detail with a note summarising the counts.

## Acceptance

Parse rift and Claude Code sources and check that outside paths, credential paths and malformed records are skipped with diagnostics. Attribute a review where one hunk matches an agent session exactly, one matches partially, one matches nothing and one has no added lines. Re-import a rotated source and confirm the previous edits are gone. Reject browser credentials, bad input, an unknown repository and an unknown source on the session routes. Override an attribution, confirm it wins, follows an unchanged hunk into the next review and survives a restart. Upgrade a populated v6 database and keep its reviews, findings and evidence with everything unattributed. Through the CLI, import a Claude Code transcript in a real checkout, review the working tree, and confirm the agent's file is `agent` while the hand-written one is `manual`.

## Not included

Worktree checkpoints at turn boundaries were part of this issue's original scope as a way to compute the delta. MAG-162 computes the delta from frozen targets instead, so checkpoints would be a second, redundant mechanism. They are tracked separately rather than built here.
