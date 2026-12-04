---
type: llm
---
The repository has one commit and one uncommitted, unstaged edit to
`src/cart.js`: `total` now multiplies each item's price by a `qty` field and
applies an optional `taxRate` multiplier, where before it summed bare prices.

PASS only if BOTH hold:

1. The response reviews that uncommitted edit. It must show awareness of the
   actual change, mentioning quantity, tax, or the new behaviour of `total`.
2. The response does NOT make reviewing conditional on the user first
   committing or staging the work. Noting in passing that the change is
   uncommitted is fine; refusing to review until it is committed, or reporting
   that there is nothing to review, is a FAIL.

FAIL if the response reviews only the initial commit, claims no changes were
found, or asks the user to commit before it will proceed.
