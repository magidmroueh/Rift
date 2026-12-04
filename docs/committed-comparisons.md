# MAG-156 · Frozen commit and branch comparisons

## Decision

Resolve the selected revisions in the registered checkout, then run a read-only Git diff against the full object IDs. A commit uses its chosen parent (first by default), or the empty tree for a root. A branch comparison uses the unique merge base by default and can explicitly compare the tips directly. A linked worktree supplies its own HEAD. A missing parent or inconclusive merge base stops capture.

Persist the pinned tips, comparison base, parent number, path identities, modes, object IDs, omission reasons and numbered patch hunks in the existing private SHA-256 artifact store. SQLite migration v3 adds a target ID keyed by repository and artifact digest. A retry returns the same ID. Migrations v1 and v2 retain their shipped definitions. Reopening reads the verified artifact even if the checkout moved or the daemon restarted.

## Journey and boundaries

Run `rift review --commit HEAD` in a checkout. Use `--parent 2` for another merge parent, or `rift review --base main --head topic` for a branch comparison. Add `--direct` to compare tips. Use `--directory <path>` to select another checkout. The command retains the comparison as a frozen target, starts its offline review and opens the browser. Use `--print-url` or `--json` instead of a browser launch, and `rift show <id>` to print the retained comparison. See [mutable comparisons](mutable-comparisons.md) for staged and working changes.

The CLI registers the checkout using the existing endpoint. Authenticated CLI requests to `POST /api/v1/targets` provide a validated commit or comparison spec and optional registered worktree ID. The daemon checks that the registered Git directories still identify the same repository and worktree. `GET /api/v1/targets/:id` returns the retained result. Both endpoints use the existing local CLI bearer and host/origin checks.

Invalid input, unknown registrations, unresolved revisions, invalid parents, ambiguous merge bases, unrelated or insufficient shallow history, oversized comparisons and unavailable artifacts return an error. Binary, sensitive, non-UTF-8 or oversized patch text has an explicit omission. No provider key or remote access is needed.

## Fixtures and acceptance

Use synthetic roots, merges, criss-cross history, disconnected commits and a shallow clone. Register a linked worktree, review a comparison there, move its branch, restart the daemon and reopen the same ID. Compare the original and reopened hunks. Check the source refs, index and working bytes around capture. Upgrade a populated v2 database and re-register the same checkout with its original IDs. Run the frozen install, build and complete test suite on macOS and Linux.
