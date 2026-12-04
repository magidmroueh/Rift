# MAG-165 · Credential redaction

## Decision

Redaction protects the artifact from carrying a credential, and it must not cost the reviewer the code. The earlier rule failed both ways: it dropped **every hunk of a file** when any line matched, and it matched credential *names*, so `password: string` made a whole file unreadable while `SESSION_SIGNING_KEY=s3cr3t` went through. Thirteen of Rift's own sixty-nine tracked files would have been blanked, and in an end-to-end run the reviewer could not read the authentication file it most needed.

Detection now runs per hunk and looks for a credential *value*. A hunk is omitted when it holds a private key block, a known provider prefix such as `ghp_`, `sk-`, `AIza` or `AKIA`, a JSON Web Token, a URL carrying inline credentials, or a literal assigned to a credential-named field. A literal counts only when it is quoted without whitespace, or bare and not readable as an identifier or dotted path, and when it is long or carries a digit. That last test is what separates the secret from the name: `credentialRef: "cli-token"` is a label, `password = "hunter2"` is not.

An omitted hunk keeps its position and counts. Its text is replaced with an empty string and it carries `omission: "sensitive_text"`, so the review lists it as its own observation ending in `· content omitted` and the surrounding hunks stay readable. The field is absent on artifacts frozen before this change, which therefore reopen unchanged. Sensitive paths such as `.env` are still omitted whole, by path, before their content is read.

Because the working-tree path no longer blanks a blob before diffing, a secret-bearing file is written to a private temporary copy with mode 0600 and removed immediately after the diff. The bytes already exist in the checkout; the artifact never receives them.

## Boundaries

A hunk is the unit. A brand new file arrives as a single hunk, so a key in a new file still hides that file's content, which is the correct outcome for a file that is mostly its own secret. Detection is textual and deliberately conservative: it does not score entropy, so a random-looking value assigned to a plainly-named field is retained, and a long word-shaped literal assigned to a credential-named field is omitted.

## Acceptance

A table of fifteen keep cases and ten omit cases covers type annotations, schema fields, destructuring defaults, comments, references such as `process.env.SESSION_TOKEN`, placeholders and masked values on one side, and literals, ini and env assignments, provider prefixes, a JWT, a key block and a credentialed URL on the other. Rift's own tracked sources must produce no match at all. A committed change and a working-tree change each edit a file at two distant points, and only the hunk carrying the key is omitted while the hunk declaring `password: string` stays readable, with the secret absent from the serialized artifact. The review surfaces the omitted hunk as its own observation. An artifact written before per-hunk redaction still reopens and reviews.
