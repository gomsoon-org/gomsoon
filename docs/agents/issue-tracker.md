# GitHub Issues

Track specs and tickets in [gomsoon-org/gomsoon](https://github.com/gomsoon-org/gomsoon/issues).
Use the GitHub CLI from this repository. Before the first write, run
`gh repo view --json nameWithOwner` and verify the target is `gomsoon-org/gomsoon`.

## Publish a spec or ticket

- For a single task, create one issue with the spec and acceptance criteria. Apply `ready-for-agent`.
- For multiple tasks, create a parent issue with the spec. Apply `ready-for-agent` only to its sub-issues.
- Create blockers first. Use native sub-issues and dependencies so GitHub shows the work that can start.
- Assign issues to the project owner by default. Pass the owner's login to `--assignee`.
- Keep public descriptions in English. Omit secrets, personal information and local machine paths.

For example, given an existing parent and two blockers, replace the placeholders below with their issue numbers and the owner's login. Omit `--blocked-by` for a ticket with no prerequisites.

```sh
gh issue create --title "Ticket title" --body-file ticket.md \
  --assignee OWNER --label ready-for-agent \
  --parent PARENT --blocked-by FIRST,SECOND
```

## Read and verify

- List work with `gh issue list --state open --label ready-for-agent`.
- Read a ticket with `gh issue view NUMBER --json title,body,comments,assignees,labels,parent,blockedBy`.
- Check the parent with `gh issue view PARENT --json subIssues`.
- Start a ticket only when it has no open blockers. Check the open count with
  `gh api repos/gomsoon-org/gomsoon/issues/NUMBER --jq '.issue_dependencies_summary.blocked_by'`.
- To link existing tickets, use `gh issue edit NUMBER --parent PARENT` and
  `gh issue edit NUMBER --add-blocked-by BLOCKER`.

Pull requests are for code review. Track new requests in issues.

## Provider tickets

For every new or changed provider, compare each existing Gomsoon control with the vendor's current CLI, protocol and SDK. Include model selection, effort, permissions, attachments, streaming, tools, cancellation, resume, context usage and compaction, accounts, usage, schedules and paired clients. Record the evidence, version and verification steps in the ticket. An omitted checkbox never waives supported behavior.

Require the vendor's exact display names and wire values. Exercise a model change, a resumed chat, a rejected setting and an unsupported feature. Verify the outbound request and outcome on desktop and paired mobile. If the current transport lacks a feature, check other official interfaces and document the specific blocker. Track vendor-only features separately.
