# MAG-162 · Delta since the previous review

## Decision

Every observation stores an identity: a digest of the file's raw path key and the hunk text without its `@@` header, or of the path, status, modes and omission for a file-level observation. A renumbered but otherwise identical hunk therefore keeps its identity. Migration v6 adds the identity and a change marker to observations, the comparison kind and a previous-run link to runs, and a carried-from link to findings. The links are plain columns rather than foreign keys so upgrades stay reversible in tests and nothing blocks future cleanup.

When the worker prepares a run it selects the baseline: the most recent ready review of the same repository and comparison kind, matched by repository identity so a relocated or re-registered worktree still finds its history. Each new observation is marked new or unchanged against the baseline's identities. Open findings on the baseline whose every cited observation is unchanged are copied onto the new run with their citations remapped and a link to the original. Findings that cite a changed or vanished hunk stay where they are. At read time the run reports the baseline, counts of new and unchanged observations, the baseline observations that are gone, the number of carried findings, and the baseline's open findings that were not carried, which are the stale ones. Resolving or dismissing a stale finding on the earlier review removes it from the list.

The comparison never reads the source checkout and does not need the baseline's artifact, so a baseline with damaged evidence still yields a delta. A first review of a kind, a review processed before this migration, and a review whose baseline predates stored identities each report no delta.

## Journey and boundaries

Review, fix something, review again. The browser opens with a panel naming the previous review and its counts, a list of observations no longer present, and the stale findings with their severity. Observations carry a new or unchanged badge and carried findings say where they came from. Through MCP, `start_review` and `get_review` return the same `delta` and a note summarising it, and every observation has a `change` field.

Two reviews of different kinds, such as staged and working, do not compare with each other. Repeating a review on unchanged input reuses the run and does not carry findings twice.

## Acceptance

Review a target with three observations, record findings on each combination, dismiss one. Review a second target of the same kind where one hunk is renumbered, one changed, one omitted file is unchanged and one file is new. Check the change markers, the gone list, one carried finding with remapped citations and the stale set. Resolve a stale finding on the earlier review and see it leave the list. Confirm a review of another kind has no delta. Upgrade a populated v5 database and read the old reviews with no delta. Through MCP, review a working tree twice with an edit between and check the delta, the gone observation and the stale finding. In the browser, stage a further edit, review again and see the delta panel, the previous-review link and the new badge.
