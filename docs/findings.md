# MAG-161 · Findings against cited hunks

## Decision

A finding is a reviewer's statement about a review, written by an agent or a person, that cites one or more observations in the same run. Migration v5 adds `review_findings` and `review_finding_citations`. The citation table carries the run ID and a composite foreign key to the run's observations, so a citation outside the run is impossible to store. Each finding has a severity of high, medium, low or note, a plain-text statement, an optional suggestion, an author label, and a status of open, resolved or dismissed.

A batch of findings is one transaction. Any citation outside the run rejects the whole batch and writes nothing. A finding on a run that is still queued or has failed is rejected as pending. Each finding carries a fingerprint over its author, severity, statement, suggestion and sorted citations, unique within the run, so a retried reviewer that repeats a batch gets the existing records back with their current status and creates nothing. The free-form draft remains separate.

## Journey and boundaries

An agent calls `add_findings` through the MCP server, or `POST /api/v1/reviews/:id/findings` with the CLI credential or a browser session. The browser lists findings above the observations with a severity badge, statement, suggestion, author and status. **Show evidence** opens the cited hunk and marks the observation. **Resolve**, **Dismiss** and **Reopen** change the status through `PATCH /api/v1/reviews/:id/findings/:finding`, which needs the daemon Origin from a browser. `get_review` returns findings with their statuses, so an agent sees what a person dismissed.

Statements are stored and rendered as text. Batches are limited to 100 findings of up to 4096 characters, each citing at most 32 observations. Findings survive daemon restarts and the v4 to v5 upgrade keeps existing reviews, observations and drafts.

## Acceptance

Record a batch of two findings against two observations of a ready run and read them back with their citations. Repeat one finding and get no duplicate. Record the same statement under another author and get a new finding. Send a batch where one citation belongs to another run and verify nothing was written. Dismiss a finding, reject an invalid status and an unknown finding, reopen storage and read the statuses back. Upgrade a populated v4 database. Through the MCP server, record and update findings and read the statuses in `get_review`. In the browser, see a finding on its hunk, dismiss it, restart the daemon and see it still dismissed.
