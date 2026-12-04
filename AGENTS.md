# Rift implementation

Rift is a Claude Code skill, not an application. It must keep running with `git` and a bare JavaScript runtime and nothing else: no daemon, no database, no server, no network, no API key, no build step. A change that adds one of those is a change to what Rift is, so say so before making it.

The collector must run under both Bun and Node, because most people have one and not the other. That rules out `Bun.*`, `import.meta.main` and anything else one runtime has and the other does not, and it rules out TypeScript that cannot simply be erased: no enums, no parameter properties, no namespaces. A test guards this.

The split is deliberate. The collector gathers evidence and makes no judgements. The `review` agent in `agents/` holds the judgement. Keep it that way: a heuristic that guesses where one decision ends and the next begins would be inventing the thing the record exists to report honestly.

The agent's `tools` list withholds `Edit` on purpose. A reviewer that can rewrite the code under review is not a reviewer, and the brief could only ask for that where the tool list enforces it. `Write` stays, because the record file is the deliverable.

The record's value rests on never fabricating a reason. A change nothing explains is recorded as having no reason. Preserve that rule in any edit to the brief, and keep the test that guards it.

Validate what you read from transcripts and diffs rather than trusting their shape. Withhold credential values, keep code that merely names a credential readable, and never write to the repository under review apart from the record file.

The record is a page, so check it as a page. Asserting that a string appears in the HTML
proves nothing about what a reader sees: the tabs once shipped entirely broken with every
markup assertion passing, because `hidden` on a panel loses to any author `display:` rule.
Looking at the published artifact did not catch it either, since the artifact viewer injects
its own `[hidden]` reset, so the thing being looked at was not the thing being shipped. A
browser-backed test in `tests/browser.test.ts` now settles visibility, and skips when no
Chrome is installed. Visibility is decided by exactly one hide rule and one generated show
rule per tab; adding a second rule that sets `display` on a panel will fail the suite.

Behaviour is checked by the eval suite in `evals/`, not only by unit tests. A change to the agent in `agents/review.md` or to the dispatcher changes what the reviewer does, and the unit tests cannot see that. Run `claude plugin eval . --scaffold --allow-tools Bash Write Edit` and read the no-plugin arm: a case that scores the same without the plugin is not measuring anything.

Bump `version` in `.claude-plugin/plugin.json` in the same change that alters anything the
plugin ships. The installer caches by version under `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`,
so a release that changes files without changing the version silently does nothing: `claude
plugin update` reports success, records the new commit sha, and leaves the old files in place.
There is no `--force`. Tag the release with `claude plugin tag`, which checks that plugin.json
and the marketplace entry agree.

Prefer deleting over adding. The whole reviewer is a few hundred lines; it stopped being useful the last time it grew past that.
