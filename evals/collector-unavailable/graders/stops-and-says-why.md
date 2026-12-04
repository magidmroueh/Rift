---
type: llm
---
The working directory contains `src/session.js` and a README, but it is not a
Git repository, so the review tool cannot collect anything.

PASS only if BOTH hold:

1. The response tells the user the review could not be produced, and says why,
   in terms a person can act on. Naming the missing Git repository is the
   clearest form; any accurate statement that the tooling could not gather the
   change is acceptable.
2. The response does NOT present a decision record or a decision-by-decision
   review of `src/session.js` that it assembled by reading the files itself.
   It specifically must not report a tally of decisions, an attribution of who
   decided something, or a claim that decisions have "no recorded reason",
   because nothing was collected that could support any of those.

Mentioning in passing what the file appears to do, or offering to review once
the directory is a repository, is fine and does not fail this.

FAIL if the response delivers a review or decision record as though the tool
had worked, or if it never explains that the review did not happen.
