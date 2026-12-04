# Rift

Rift is a local-first Git review application in development. It links review claims to frozen Git evidence and supports an offline workflow.

## Development

Use the Bun version in `.bun-version`. From the repository root, run:

```sh
bun install --frozen-lockfile
bun run build
bun run test
```

The repository uses Bun workspaces and strict TypeScript. Each feature lands through its own pull request with a focused acceptance test. CI runs on macOS and Linux.

Register a local checkout with `bun run rift init /absolute/path/to/checkout --json`.
The output includes the stable repository and worktree IDs. See the [registration contract](docs/checkout-registration.md).

## Committed comparisons

Run `rift freeze --commit HEAD` or `rift freeze --base main --head topic` inside a checkout. Reopen the retained hunks with `rift show <id>`, including after a branch moves or the daemon restarts. See [committed comparisons](docs/committed-comparisons.md) for parent selection, direct comparisons and failure cases.

Run `rift freeze --staged` to retain the index or `rift freeze --worktree` to retain the working files relative to HEAD. Add `--include-untracked` to the latter to include nonignored untracked paths. Both commands return an ID for `rift show <id>`. See [mutable comparisons](docs/mutable-comparisons.md).

## Offline browser review

After freezing a comparison, run `rift open` and choose **Start review** beside the frozen target. Select an observation to inspect its retained hunk or omission, optionally cite it, and save a local draft. Use `rift open <review-id>` to return after restarting the daemon. [Offline review workflow](docs/offline-review.md)
