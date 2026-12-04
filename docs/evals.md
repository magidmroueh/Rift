# M3 · Evals, scores and gates

## Decision

A review ends in a decision, not an inventory. Rift asks a fixed set of named questions about a change, keeps the answers, watches them across runs, and turns them into one verdict: ready to merge, a human is required, blocked, or still waiting for scores.

Rift holds no model. An eval is a definition Rift stores and hands out; the coding agent already in the user's session reads the rubric, judges the retained evidence and submits a score with a rationale. That keeps the tool local, avoids a provider key and a sandbox, and puts the judgement in the model the user already trusts with their code.

Definitions live in the repository at `.rift/evals/*.md`, frontmatter for `name`, `description` and `weight`, body as the rubric. A repository with none gets the shipped correctness, security and slop evals. A malformed file is reported by name and leaves the rest usable. Each definition carries a digest over its name, weight and rubric; a score records the digest it was made against, so editing a rubric marks the old score out of date rather than quietly keeping it.

Gates live at `.rift/gates.toml`: a minimum score, an optional per-eval minimum, whether stabilisation is required, whether a regression trips, and evals that always want a person. The default requires 70, fails on a regression and requires the scores to settle. A gate naming an eval that does not exist blocks rather than silently passing, and a broken file keeps the previous defaults and says why.

The verdict is recomputed from stored scores on every read. Tightening a gate re-decides an existing run with no rescoring.

## Stabilisation

A single pass is not evidence. Each eval carries its last runs, and its movement is read from that series: improving, regressing, stable, or unsettled when the score has changed direction inside the window. A score that jumped up after falling is unsettled, not improving, because it has not converged.

A run has stabilised when every eval is scored and every one is stable, which takes at least two runs of the same comparison kind in the same repository. Until then the default gate asks for another loop and says so. This is the point of the design: the signal that agentic work is finished is that repeated loops stop moving the scores.

## Journey

```sh
rift review --staged          # capture, then print the verdict and the scores
```

The agent calls `list_evals` for the rubrics, reads the retained hunks, and calls `submit_scores` once with every eval. The response is the verdict, so the agent knows whether to fix something and loop or to hand over. `rift review` prints the verdict first and exits non-zero when a human is required, so it can sit in a script. The browser opens on the verdict, then the evals with their trend and rationale, with findings beneath and the hunks behind a disclosure.

## Acceptance

Score a change where security comes in low: the verdict names the security gate. Fix it and score again, and once the scores hold steady the verdict clears. Raise the threshold in the gate file and the same run flips back with no rescoring. Edit a rubric and the score is marked out of date. Scores survive a restart, a queued run refuses them, and an unknown eval leaves the run unscored.
