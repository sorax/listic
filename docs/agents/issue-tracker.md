<!-- werkbank:rules begin file=issue-tracker source=viakom-skills sha=8ae1b4459d77520ca80e2809b226d2582ae9e097 release=0.3.0 -->
<!-- Generated from rules/issue-tracker-github.md of the bundle entwicklung 0.3.0. Do not edit between these markers; check or update with the skill `setup-repo` from the bundle `entwicklung` (`/entwicklung:setup-repo`), tracker `github`. Local settings inside that keep their value: the "PRs as a request surface" flag and the JSON under "## Ticket-Dev GitHub-Beziehungen". Everything outside the markers belongs to this repo. -->

# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --comments`, filtering comments by `jq` and also fetching labels.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh pr list --state open --json number,title,body,labels,author,authorAssociation,comments` then keep only `authorAssociation` of `CONTRIBUTOR`, `FIRST_TIME_CONTRIBUTOR`, or `NONE` (drop `OWNER`/`MEMBER`/`COLLABORATOR`).
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (`gh api` on the sub-issues endpoint). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only, the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any labelled `wayfinder:map` or `wayfinder:implementation` (children that aren't decisions), drop any with an open blocker (`issue_dependencies_summary.blocked_by > 0`, or an open issue in the `Blocked by` line) or an assignee; first in map order wins. The label filter is an **exclusion** list, not a list of the four types: a ticket whose type label is missing then surfaces on the frontier instead of vanishing from it silently.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.

## Implementation-map operations

Used by `/to-spec`, `/to-tickets`, and `/ticket-dev`. An **implementation map** is the spec issue that collapses a cleared stretch of a wayfinder map into one buildable **tranche**, carrying its build tickets as children.

- **Implementation map**: an issue labelled `wayfinder:implementation`, linked to the wayfinder map as a sub-issue, whose body is the spec. Its title is the spec's title — tranches are cut when something is decided, not in sequence, so they carry no number.
- **Build ticket**: an issue linked to the implementation map as a sub-issue (so a grandchild of the wayfinder map), labelled `ready-for-agent`, with a `## Decisions` section linking the closed wayfinder tickets it rests on.
- **Progress**: GitHub's native sub-issue progress bar on the implementation map. It closes when every build ticket under it is closed. An open tranche may absorb later tickets; a closed one never reopens — new work becomes a new tranche, so a full bar stays true.

## Ticket-Dev GitHub-Beziehungen

Local setting, read by `/ticket-dev` from the committed remote default branch. `native` uses GitHub sub-issues and issue dependencies; `body` uses the `## Parent` / `Part of` and `## Blocked by` fields of the child issue described above. Change it deliberately: it takes effect only after commit and merge into the default branch, and never falls back silently.

```json
{"sub_issues":"native","blocked_by":"native"}
```
<!-- werkbank:rules end file=issue-tracker -->
