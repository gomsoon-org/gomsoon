---
title: "Schedule a weekday report"
intro: "Have a fresh chat summarize recent commits each weekday and check the first result before leaving the job running."
order: 112
---

## Make the prompt self-contained

In **Schedules**, choose the project folder. The next run won’t inherit this conversation. Include the source, time window and format in the saved prompt.

```text
Read the current branch’s Git log for the last 24 hours.
Group commits by area and include each short commit ID.
If there were no commits, say so. Do not edit files or publish anything.
```

This reports what is already in the checkout. It does not require updating the branch or sending the result anywhere.

## Preview the time

Choose a suitable provider and restrict access to what the job needs. Set the time zone explicitly. For 09:00 Monday through Friday, enter `0 9 * * 1-5`. Read the upcoming times before saving.

## Check one run

Choose **Run once**. Open the run from history, compare its report with the local log and check for unanswered permission prompts. A manual run counts toward the run limit. Increase the limit first if you need to preserve the remaining runs.

If nothing starts while the window is closed, check [the daemon](/docs/daemon/) and whether the Mac was awake.
