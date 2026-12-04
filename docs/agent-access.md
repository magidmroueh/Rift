# MAG-160 · Agent access over MCP

## Decision

`rift mcp` serves Rift's review tools over stdio using the Model Context Protocol. The server is a thin client of the daemon: it discovers or starts the daemon the same way the CLI does, authenticates with the private CLI credential, and never receives or returns a token. The agent configures the server once per machine and names a checkout directory per call. Reviews, observations and evidence keep the shapes of the HTTP API, so a shell-only agent can use `rift review --json` and `rift show --json` for the same data.

Eight tools cover the loop. `list_evals` returns the rubrics for a review and `submit_scores` records a score and rationale for each, returning the verdict; see [evals](evals.md). `start_review` registers the checkout, retains the selected staged, working, committed or branch comparison, starts the offline run, waits for its observations and returns them with retained hunk text in one response. `get_review` returns the same payload for an existing review, including its findings. `get_evidence` resolves one citation inside a review and rejects citations from other reviews. `add_findings` records reviewer findings against cited observations and `update_finding` changes a finding's status. See [findings](findings.md). When an earlier review of the same repository and comparison kind exists, the payload carries a `delta` and each observation says whether it is new or unchanged. See [review delta](review-delta.md). `list_reviews` lists reviews for the repository containing a checkout, newest first, with a cursor.

Errors are tool results, not protocol errors. Each carries the same code the CLI prints, such as `unknown_revision`, `ambiguous_merge_base`, `worktree_required`, `unknown_review` or `unknown_citation`, and a sentence a person can read.

## Configuration

Point Claude Code at the checkout's CLI with the pinned Bun on the PATH:

```sh
claude mcp add rift -- bun /absolute/path/to/Rift/apps/cli/src/index.ts mcp
```

Set `RIFT_DATA_DIR` in the server's environment to use a different state directory. The daemon starts on demand and keeps running after the agent disconnects. Stop it with `rift daemon stop`.

The repository ships a project-scoped `.mcp.json`, so the server is configured for anyone working in this checkout. The `rift-review` skill drives these tools from a subagent; see [the review skill](review-skill.md).

Each observation carries an attribution when an approved session source covers the repository. See [attribution](attribution.md).

## Boundaries

The server writes nothing to the repository. Observations are mechanical, one per retained hunk or omitted file, and the response says so. Omitted content keeps its reason and never its bytes. A review whose artifact is damaged reports a failed state. A directory outside a Git repository, a bare repository asked for staged changes, and an unknown review or citation each return a named error. Responses can be large: a review returns every hunk up to the artifact limit.

## Acceptance

Drive the server with the SDK client over stdio against a temporary data directory. Start a working-tree review of a synthetic checkout and read the hunk text back. Read the same review again, reuse it on a repeated start, resolve one citation and reject a foreign one, list reviews for the directory, and check the error codes for an unknown revision, incomplete input, a missing directory, a bare repository, and an unknown review. Stop the daemon and read the review again through the server. Configure the server in Claude Code and ask the agent to review the working tree without running Git itself.
