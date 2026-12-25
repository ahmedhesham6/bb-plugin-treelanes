---
name: pr-proof
description: Proof and readiness rules for a pull request of code that will merge. Use when you open or update a PR, decide on a bot review finding, or report a PR ready.
---

# PR Proof

## Proof is a run

A check passes when a run shows it: a command you executed and its output, quoted in the receipt or the PR. Green tests against fakes show only that the code matches the fakes.

- For each external API the change calls, make one real call before the PR is ready, in a sandbox, the dev environment or a local stack in read-only mode. Save the real reply, remove secrets and personal data from it, and build the test fixture from it.
- Treat a claim from a person or a document as a hypothesis until a real call confirms it.
- When no safe real call exists, add the call to **Not verified** with the check to run on dev after merge.

## Bot findings

Fix each Greptile P1 and each Cursor Bugbot finding at Medium or higher. To decline, defer or mark one as a false positive, bring it to the user with your reason and wait for their decision.

## When review keeps finding edge cases

A second round of findings on the same function shows that the function accepts too much. Stop adding a branch per example.

1. List what real callers and real data send. Take that from the code, the tests, the logs or the task, not from the finding.
2. Write one rule that accepts exactly that, and refuses or falls back for all the rest. Delete the branches that the rule makes needless.
3. Answer all findings of the round with that one rule. A finding about input that no caller sends gets a reply, not code.

A fix that is longer than the change under review, or that parses a public format by hand, has gone too far. Offer the user the one rule and its limit, and wait. This holds for Medium and High findings too: the rule is the fix.

## Ready

Report the PR ready only after the bot reviews of its latest push finish.

Then try to prove yourself wrong once: name the way this change could hurt normal use, and check it against the largest real data you can read, not a sample. Give the count. A main claim that no run shows means the PR is not ready; say so in the first sentence.

## PR body

Parse each Mermaid diagram before you publish the body, for example with `npx -y @mermaid-js/mermaid-cli -i <body.md> -o /tmp/out.md`, and fix each error. A `;` inside a message or a note ends the line and breaks the diagram. If you cannot parse it, use a plain text list in place of the diagram.

Copy the accepted-risk lines from the bug-hunt result. End the body with a **Not verified** section: each check you skipped or could not run, and why. Leave it empty only when a run showed every changed path. When the user says "go faster" or "just finish", cut scope and keep the list complete.
