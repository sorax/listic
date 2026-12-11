<!-- werkbank:rules begin file=repo-content source=viakom-skills sha=8ae1b4459d77520ca80e2809b226d2582ae9e097 release=0.3.0 -->
<!-- Generated from rules/repo-content.md of the bundle entwicklung 0.3.0. Do not edit between these markers; check or update with the skill `setup-repo` from the bundle `entwicklung` (`/entwicklung:setup-repo`), tracker `github`. No local settings inside. Everything outside the markers belongs to this repo. -->

# What belongs in the repository

The repository holds the product: code, tests and the documentation that describes them. How a change was built and accepted is recorded in the tracker and in Git. Write ticket comments the way `issue-tracker.md` describes.

## Acceptance evidence

- Record acceptance as a short ticket comment: date, software version (commit SHA or release), result, and links to the CI runs.
- Review results, copies of source files and logs of failed runs stay out of the repository. Git history and the PR or MR comments already hold them.
- An evidence file in the repository is the exception: at most one compact file per ticket, and only when the ticket explicitly asks for it.

## One-off code

One-off code is code that never runs again after acceptance, such as an acceptance script, a one-time admin action or a one-time data conversion. Framework migrations, repeatable provisioning and rarely repeated operations scripts such as a restore are product code. When in doubt, it is product code.

One-off code stays off the default branch and needs no TDD suite. Up to about 50 lines, it goes into a ticket comment. Longer one-off code is committed on the task branch and removed again in its own commit before the merge.

## Operations notes

Operations notes describe the intended procedure and its commands. History, hashes and the limits of what was verified go into ticket comments.
<!-- werkbank:rules end file=repo-content -->
