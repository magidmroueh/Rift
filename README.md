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
