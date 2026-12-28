---
title: "Git worktrees"
intro: "Give each task its own checkout, reopen a branch you already have or deliberately work in the main folder."
order: 20
---

## Choose a checkout

Click **+** beside a repository. Before the first message, choose **New worktree** for an isolated working folder or **Main folder** to edit the original checkout. A draft alone creates no files.

To start from a specific branch, use **New worktree** in the repository menu. A new branch normally starts at the remote’s default branch. Pick another base if the task depends on unmerged work. Selecting a branch already checked out opens the existing folder.

![Two branches of the same repository with separate conversations](../assets/screens/d-branch.webp)

## Why the name changed

A generated name such as `quiet-seoul` can change after the first saved prompt. Gomsoon asks the same provider account for a short branch name once. The folder stays put. A name you typed is left alone.

## Before you clean up

Copy anything you need first. Ignored files can be deleted even when the preview does not list them. Archiving a Gomsoon-created worktree can delete its folder while keeping the branch. Archiving an external checkout removes it from the list and leaves its directory alone.

See [project setup](/docs/worktree-config/) for automatic setup and [archive behavior](/docs/archives/) for recovery.
