---
name: linear-issues
description: File and implement Linear issues for the oxide repo. Gives the workspace, the team, and the labels, and the rules that select the project and the assignee. Use it when you create or update a Linear issue for work in this repo.
---

# File a Linear issue for oxide

Use the values and the rules below when the user asks you to file an issue for oxide work. Use a different team or project only when the user names it.

## Values and rules

- **Workspace**: `aztec-labs`.
- **Team**: `Oxide` (key `OX`, id `fc5e00c7-2170-40d9-a3af-6dd357f7bffa`). Issue identifiers are `OX-<n>`.
- **Project**: Call `mcp__linear-server__list_projects` with `team` set to `OX`. Select the open project whose name and summary match the topic of the issue. An open project has a status type that is not `completed` or `canceled`. If no open project matches, ask the user.
- **Labels**: Use `Infrastructure` for work on `infra/`, `aws/`, `enclave/`, `.github/workflows/`, AWS provisioning, or CI. Use `Contract Development` for work on `l1-contracts/`, `noir-projects/`, or the protocol. Do not use `Contracts`, because it has the same meaning as `Contract Development`. Use only the labels that `mcp__linear-server__list_issue_labels` returns for team `OX`. Do not create a label.
- **Assignee**: Use the primary owner from `CODEOWNERSHIP` at the repo root:
  1. Find the last line in `CODEOWNERSHIP` whose pattern matches the main path of the work. When several patterns match, the last one wins.
  2. Take the first handle on that line. That handle is the primary owner.
  3. Get the GitHub name of the handle with `gh api users/<handle> --jq .name`.
  4. Call `mcp__linear-server__list_users` with `query` set to the GitHub name. If no user matches, call it again with the first name only.
  5. If exactly one active user matches, set that user as the assignee. Otherwise, ask the user.

## Tool usage

Call `mcp__linear-server__save_issue` to create or update an issue. Use these fields:

- `assignee`, not `assigneeId`. It accepts an email, a name, a user ID, or `"me"`. Use the email when you know it.
- `priority`: `1` is Urgent, `2` is High, `3` is Medium, `4` is Low, and `0` is no priority.
- `description` is markdown. Pass real newlines and Unicode characters. Do not pass escape sequences such as `\n`.
- `team`, `project`, and `labels` accept names or IDs.
- `labels` replaces all the labels of an existing issue. To change one label of an existing issue, use `addLabels` or `removeLabels`.

## When the rules do not apply

Ask the user for the team and the project when the work is for a different aztec-labs team, for example Devnet or DevRel.

## Issue description

Write the description so that a reader can start the work without a question to the author. Put these sections in this order:

1. **Context**: What the work is and where it is in the system. Link to the applicable files or modules.
2. **Why necessary**: What breaks or stays blocked without the work, and what risk the work removes.
3. **Recommendation**: The concrete next steps. When the user gives a ship date, state whether to do the work before that date or after it, and why.

When the change is one line, for example "set flag X to true", write one sentence. Do not add empty sections.

# Implement a Linear issue

Use the branch name that Linear gives for the issue. It is the `gitBranchName` field that `save_issue` and `get_issue` return, for example `mitch/ox-697-…`. Do not make a different name. Linear links the issue to the branch and to the PR through this name.

While you do the work, add short comments to the issue for each important result.

When you finish, write a final summary. Include these items:

- The state of the branch.
- Whether the issue is ready to close.
- A short description of each follow-up issue to create.
