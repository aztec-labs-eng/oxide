---
name: linear-issues
description: Filing/Implementing Linear issues from the oxide repo. Pins the workspace, team, project, and labels to use so issues land in the right place without re-querying. Use whenever creating or updating Linear tickets that describe work in this repo.
---

# Filing Linear issues from oxide

The oxide repo's work is tracked under one specific Linear project. Use these defaults silently when the user asks for an issue to be filed; only re-query when they name a different project or team explicitly.

## Defaults

- **Workspace**: `aztec-labs`
- **Team**: `Gurkhas` (key `GK`, id `fc5e00c7-2170-40d9-a3af-6dd357f7bffa`). Issue IDs are `GK-<n>`.
- **Project**: `Obsidion Portal and Infra` (id `923366d6-d223-4c3c-9981-604faf0141ac`, slug `obsidion-portal-and-infra-0898769ef0f1`). Live at https://linear.app/aztec-labs/project/obsidion-portal-and-infra-0898769ef0f1.
- **Default label**: `Infrastructure` for anything touching `terraform/`, `enclave/`, `.github/workflows/`, AWS provisioning, or CI. Use `Contract Development` for `l1-contracts/`, `noir-projects/`, or protocol-level work. Don't invent new labels — list with `mcp__claude_ai_Linear__list_issue_labels` first if uncertain.
- **Assignee**: ask, or use the active user's own Linear identity. There is no repo-wide default assignee.

## Tool usage

The Linear MCP tool to call is `mcp__claude_ai_Linear__save_issue`. Notable fields:

- `assignee` (NOT `assigneeId`) accepts email, full name, display name, user ID, or the literal string `"me"`. Use email when known.
- `priority`: `1`=Urgent, `2`=High, `3`=Medium, `4`=Low, `0`=No priority.
- `description` is markdown — pass real newlines and Unicode characters, not shell-style escape sequences. The MCP rejects `\n`-style escapes.
- `team`, `project`, `labels` accept names or IDs; names from this skill work directly.

## When to use vs not use

Use these defaults silently when:

- The user says "create a Linear issue for X" or "file a ticket" while working in the oxide repo.
- The work being described is part of the oxide product (TEE portal, Nitro enclave, deploy pipeline, contracts, frontends).

Re-query before defaulting when:

- The user names a different project or team explicitly.
- The work is cross-team (e.g., a request to Devnet, DevRel, or another aztec-labs team).
- It has been more than a few months since this skill was last updated — IDs and team membership can drift.

## Description-quality rubric

Issues filed from this skill should give the reader enough context to start work without re-asking the author. Each issue body should cover, in order:

1. **Context** — what this is and where it sits in the system (link to specific files or modules if relevant).
2. **Why necessary** — what breaks or stays blocked without it; what risk it mitigates.
3. **Recommendation** — concrete next steps. When the user has flagged a shipping deadline (e.g., "we ship in two weeks"), say explicitly whether to do the work now or defer, and why.

Avoid generic boilerplate. If the work is genuinely a one-line task ("flip flag X to true"), say so plainly — don't pad with sections.

# Implementing Linear issues

When asked to implement a Linear issue, keep the issue updated with high value, concise comments as you work.

When you've finished work, include a final summary of how you left the state on the branch, and if you believe the issue can be closed, and a brief description of the follow on issues that ought to be created.
