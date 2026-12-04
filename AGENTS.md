# Rift implementation

Rift is a Claude Code skill, not an application. It must keep running with `git` and `bun` and nothing else: no daemon, no database, no server, no network, no API key. A change that adds one of those is a change to what Rift is, so say so before making it.

The split is deliberate. The collector gathers evidence and makes no judgements. The brief in `references/reviewer.md` holds the judgement and is passed to the reviewer verbatim. Keep it that way: a heuristic that guesses where one decision ends and the next begins would be inventing the thing the record exists to report honestly.

The record's value rests on never fabricating a reason. A change nothing explains is recorded as having no reason. Preserve that rule in any edit to the brief, and keep the test that guards it.

Validate what you read from transcripts and diffs rather than trusting their shape. Withhold credential values, keep code that merely names a credential readable, and never write to the repository under review apart from the record file.

Prefer deleting over adding. The whole reviewer is a few hundred lines; it stopped being useful the last time it grew past that.
