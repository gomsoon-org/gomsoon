---
title: "Account order"
intro: "Choose which account Gomsoon tries first and what happens when it hits a limit."
order: 30
---

## Set the order

1. On your Mac, open Settings → Providers & Accounts. Choose a provider such as Claude Code.
2. Use Scan default CLI if the default login is missing. To add another login, choose Add Claude account or the equivalent for your provider. Check your plan allows multiple accounts first.
3. Drag accounts into priority order. Look for Next to run. In the sidebar, use Account order to override the order for a workspace. Git worktrees share the repository’s order.

> Example: Work hits its limit while fixing a test. With automatic switching enabled, Gomsoon tries Personal next. Use default order removes the workspace override.

![Three Claude accounts arranged by priority](../assets/screens/d-accounts.webp)

## When all accounts hit a limit

1. Check Auto-fallback on quota limit and Wait & auto-resume when all exhausted. Both start on for each provider. Turning off fallback limits retries to the first enabled account.
2. Gomsoon waits for the earliest eligible reset. If the reset time is unknown, it retries after an hour. Cancel stops the wait. If every sign-in has expired, sign in again.

> A switch can start a new session. Antigravity carries recent context and partial progress forward. A missing model can stop the task.

Additional Antigravity accounts work with the same home folder as your default login. Global rules, Git settings and files in Documents stay available after a switch. Sign-ins and conversation history stay separate.

## Check which setting you changed

The workspace override changes the order only. Enabling or disabling an account, renewing its login and consuming its quota still affect other workspaces. New accounts join the end of a custom order.

Use [Usage history](/docs/usage/) for display preferences or [account limits](/docs/account-limits/) to diagnose a stopped task.
