# MAG-158 · Offline review and local drafts

## Decision

Use the frozen target as the sole input to an offline review. SQLite migration v4 adds one durable baseline job per target and pipeline, a run-scoped citation index, and a revisioned draft. The job ID doubles as the review ID. The local worker publishes all observations and its final state in one transaction. A crash rolls the transaction back and leaves the queued job available after restart. Repeated submissions reuse the same run.

Generate one factual observation per retained hunk. Files with omitted content or only metadata get an explicit file-level observation. Store the file and hunk offsets against the immutable target; evidence reads verify the artifact digest and resolve the citation within the requested run. Draft writes include the expected revision and an optional citation from that run. A stale write returns HTTP 409 with the saved version.

## Journey and boundaries

Run `rift review` with a target selection. The CLI retains the comparison as a frozen target, starts the offline review and opens it in the browser. Select a claim to inspect the retained patch and save a local draft. After a daemon restart, run `rift open` and select the existing review, or use `rift open <review-id>`. The dashboard also offers **Start review** for a retained target without a run. Browser sessions expire on restart. Source files, provider keys, remotes and session imports are unnecessary for reopening.

The local browser uses the existing one-time bootstrap and HttpOnly session. GET requests require authentication and browser mutations also require the exact daemon Origin. CLI bearer requests use the same review endpoints. The daemon validates request shapes, IDs, cursor bounds and draft lengths. The browser renders repository data as plain text.

Under `/api/v1/reviews`, GET `/targets` pages through frozen targets, POST `/` accepts a target ID, GET `/:id` returns job state, observations and the saved draft, GET `/:id/evidence/:citation` resolves one citation, and PUT `/:id/draft` saves an edit. Missing IDs and out-of-run citations return 404. A damaged artifact produces a visible failure. A conflicting editor can inspect the saved draft while retaining their own text.

## Acceptance

Use a synthetic linked checkout with distinct index and working bytes and an explicit merge parent. Compare refs, index and working bytes around capture and review. In a real browser open a frozen target, follow its claim, save a cited draft, reject another run's citation, and preserve the saved draft on a stale edit. Advance HEAD, restart the daemon, sign in again and reopen the same hunk and draft. Run the pinned frozen install, build, Bun tests, and Playwright checks on macOS and Linux.
