---
description: Review a change as a record of decisions rather than a diff
argument-hint: "[what to review: nothing for your working tree, or staged, this commit, this branch]"
allowed-tools: ["Bash", "Read", "Glob", "Grep", "Agent", "Skill"]
---

Review the change the user named, as a Rift decision record.

Load the `decision-record` skill with the Skill tool and follow it exactly. It says how to pick the
target, how to collect the evidence, which agent to start, and what to relay afterwards.

The user's words for what to review: $ARGUMENTS

If that is empty, review the working tree.
