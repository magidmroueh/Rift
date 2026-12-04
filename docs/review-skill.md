# MAG-163 · The review skill

## Decision

`/rift-review` lives in the repository at `.claude/skills/rift-review`, so it travels with the checkout and can be packaged as a plugin later. The skill itself is short: choose a target from what the user said, spawn one subagent with the reviewer brief passed verbatim, and relay the report. The judgement lives in `references/reviewer.md`, which the main agent is told not to paraphrase, so the review criteria are a reviewed artifact rather than whatever the calling model improvises.

The review runs in a subagent for two reasons. The retained hunks never enter the main conversation, so a large change does not consume the context the user is working in, and the reviewer gets a fixed brief instead of inheriting the intent of whoever wrote the code. The brief forbids editing: no Edit, no Write, no commits. A fix belongs in a finding's `suggestion`, and applying it is the user's call in their own session.

The brief requires a citation before a claim and a named failing input before a finding is recorded, and it tells the reviewer to prefer three findings a person acts on over ten they must triage. Style and formatting are out of scope because a linter owns them. With a delta present the reviewer concentrates on new observations, since an unchanged hunk that already carries an open finding keeps the carried-forward one.

A project `.mcp.json` configures the server for this checkout. Without the MCP tools the brief falls back to `rift review --json` and `rift show --json` through the shell, reports its findings as text, and states that they were not saved along with the one-line command to configure the server.

## Journey and boundaries

In Claude Code, after making a change, say "review this". The default target is the working tree; staged, a commit with an optional merge parent, and a base and head comparison are chosen from the user's wording. The report names findings by severity with file and line, the state differences since the previous review, and `rift open <review-id>` for the evidence. Asking again after a fix marks the fixed finding stale and keeps the rest open.

Nothing requires a running daemon. Rift starts one on demand and writes nothing to the repository.

## Acceptance

Automated checks validate the package rather than the judgement: the frontmatter Claude Code loads the skill by, the trigger words in its description, the referenced brief resolving, every MCP tool the brief names being registered by the server, every CLI flag in the fallback appearing in `rift review --help`, every payload field and status the brief relies on existing in the contracts, the project configuration pointing at the real CLI entry point, and the brief retaining its no-edit and no-diff rules.

The end-to-end demo is manual. In a checkout with a real change, say "review this" in Claude Code. The report names concrete issues with file and line, each visible in the browser on its hunk. Fix one, ask again, and the report shows it stale with the others still open.
