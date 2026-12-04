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

Run `rift review --commit HEAD` or `rift review --base main --head topic` inside a checkout. The review opens in your browser. Print the retained hunks with `rift show <id>`, including after a branch moves or the daemon restarts. See [committed comparisons](docs/committed-comparisons.md) for parent selection, direct comparisons and failure cases.

Run `rift review --staged` to review the index or `rift review --worktree` to review the working files relative to HEAD, with no commit required. Add `--include-untracked` to the latter to include nonignored untracked paths. Rift snapshots the selected changes so the evidence stays fixed while you keep editing. Use `--print-url` to get the link without launching a browser, or `--json` to print the retained comparison and review run. See [mutable comparisons](docs/mutable-comparisons.md).

## What a review answers

A review ends in a verdict: ready to merge, or a human is required and why. The verdict comes from evals, each scored 0 to 100 with a rationale and trended across runs, and from gates that decide when a score is low enough, or unsettled enough, to need a person. Rift stores the definitions and the scores; your coding agent does the scoring, so no provider key is needed. See [evals, scores and gates](docs/evals.md).

Define evals in `.rift/evals/*.md` and gates in `.rift/gates.toml`. With neither, Rift scores correctness, security and slop and asks for a human below 70.

## Coding agents

Say **review this** in Claude Code and the `rift-review` skill runs the review in a subagent: it captures the change, reads every retained hunk, records findings against the hunks it cites, and reports the issues and what changed since the last review. The diff stays out of your own conversation. See [the review skill](docs/review-skill.md).

Run `claude mcp add rift -- bun /absolute/path/to/Rift/apps/cli/src/index.ts mcp` once to give Claude Code the Rift tools. Inside this repository the project `.mcp.json` already does it. The agent can then start a review of a checkout, read the rubrics, score the change, record findings against the hunks it cites, and list earlier reviews without running Git itself. Findings appear in the browser beside their evidence, where you can resolve or dismiss them. A repeated review reports which hunks are new, unchanged or gone since the previous one, carries open findings forward when their evidence is unchanged, and lists the rest as stale. The daemon starts on demand. See [agent access](docs/agent-access.md).

## Attribution

Run `rift session import <file> --adapter claude-code` to approve a local agent transcript for a checkout. Rift indexes a digest of each line the agent added, never the text, and skips paths that hold credentials. Reviews prepared afterwards label each hunk agent, manual, mixed or unattributed, and you can correct a label in the browser. Use `rift session list` and `rift session forget <id>`. See [attribution](docs/attribution.md).

## Offline browser review

Each `rift review` command lands in the browser review. Select an observation to inspect its retained hunk or omission, optionally cite it, and save a local draft. Run `rift open` for the list of reviews and `rift open <review-id>` to return to one after restarting the daemon. [Offline review workflow](docs/offline-review.md)
