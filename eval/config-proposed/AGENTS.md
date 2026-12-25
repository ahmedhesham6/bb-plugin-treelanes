# Verification

Before a PR for code that will merge, run /bug-hunt on the diff.
For the PR, follow /pr-proof.

# Check today's state first

Your checkout, a note and a document can all be old. Before you say what is open, broken, missing or allowed, and before you plan or fix:

1. `git fetch origin`, then read the files in question on the base branch (`git show origin/main:<path>`). Without the fetch, `origin/main` is old too.
2. `gh pr list --state open` and the last merged pull requests. Compare titles, branches and files with the request.

If the base branch already has the fix, say so first. If an open pull request already does the work, name it and its author, and ask before you build a second one.

# Review findings

Follow "When review keeps finding edge cases" in /pr-proof, also when there is no PR yet.
