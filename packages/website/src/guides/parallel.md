---
title: "Try two fixes in parallel"
intro: "Compare two approaches to the same problem without letting one agent overwrite the other agent’s files."
order: 111
---

## Give both chats the same starting point

Choose **New worktree** twice from the repository menu. Pick the same base branch for both and give them distinct names such as `cart-guard` and `cart-recompute`. Check the starting commit with `git rev-parse HEAD` in each checkout.

If the commits differ, stop and decide which starting point to use. A branch may have moved between checkouts.

## Give each agent one approach

In the first chat, ask for a guard that handles an empty cart. In the second, ask for a change that recalculates the total from the remaining items. Give both the same requirements and test command.

Keep the environments independent too. Separate worktrees can still use the same port or database. Give each its own local settings when needed.

## Compare and keep one change

Review both diffs, check the same test cases and inspect the command output. Save the change you want before archiving either checkout. A passing test in one folder says nothing about the other.

Read [worktree cleanup](/docs/worktree-config/) before removing a folder with local services.
