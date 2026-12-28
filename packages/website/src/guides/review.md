---
title: "Get a second review"
intro: "Ask another agent to check a change in the same checkout and bring the findings back to the original chat."
order: 110
---

## Give the reviewer something concrete

Suppose Claude Code just fixed a bug where removing the last item leaves a nonzero total. Open the [diff](/docs/terminal/) and confirm the edits are in the active checkout. Save any unsaved changes in your editor.

Check that Codex is available and that **Agent tools** is enabled. The parent needs permission to start agents. Plan mode is for the reviewer in this example. A parent in Plan mode cannot start it. Send the following to the implementing agent in a private chat:

```text
Start a Codex agent in Plan mode in this same workspace.
Review the uncommitted checkout changes. Removing the last item
should set the total to zero. Check empty and single-item carts.
Do not edit files. Report each issue with a file and a test case.
Wait for the review and summarize the findings here.
```

## Check the result

Look for a child chat under the original conversation. Read its findings before asking for a fix. If the reviewer sees a clean diff, check whether the original agent already committed the work. Ask the reviewer to compare the branch with the correct base instead.

The child receives the prompt you give it. Include the expected behavior and any constraints it needs. Use [separate worktrees](/docs/parallel/) for two agents that will both edit files.
