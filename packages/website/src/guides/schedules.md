---
title: "Scheduled runs"
intro: "Set up a recurring job and inspect its results without mixing separate runs into one chat."
order: 80
---

## Schedule a test report

1. Open Schedules, choose a folder and enter a prompt such as “Run the unit tests and summarize failures.”
2. Choose the provider, model and access mode. Set a time zone and recurrence, then check the upcoming times before saving.
3. Keep the Mac awake and the daemon running. Open a run in Schedules to see its chat or find out why it stopped.

> Full access can run commands without permission prompts. Give unattended jobs only the access they need.

![A scheduled task and its run history](../assets/screens/d-schedules.webp)

## Test without changing the next run

Choose **Run once** to start a saved job immediately, even when paused. This counts toward the run limit and leaves the next scheduled time alone. A schedule cannot run twice at once.

A completed schedule cannot be edited or started again. Check the end date and run count if controls are unavailable. Run chats are archived by default. Open the history to see each result and restore the chat if needed.

## When a run waits for you

A new Gemini CLI schedule starts in Default and can wait for answers. Changes through agent tools can require approval in Antigravity Auto and Codex modes other than Full access. Test the prompt before relying on unattended work.

Try the [weekday report](/docs/daily-report/) for a complete example.
