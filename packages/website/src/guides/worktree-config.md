---
title: "Worktree setup and cleanup"
intro: "Prepare a new checkout with selected ignored files and commands, then clean up project services before archiving it."
order: 21
---

## Copy a local file

At the repository root, list ignored files in `.worktreeinclude`. For example, put the following line in the file if your project uses a local development configuration.

```text
config/dev.local.json
```

Start a new worktree and check that the copy exists. Treat the copy as a separate file. Review its contents before letting agents work with it.

## Run setup commands

Here is a `gomsoon.json` for a project that installs dependencies with pnpm and runs a dedicated Compose stack per worktree. Leave out teardown if other checkouts share those services.

```json
{
  "worktree": {
    "setup": ["pnpm install"],
    "teardown": ["docker compose down"]
  }
}
```

Setup runs in a terminal after you approve the list for that repository. Changes to the command list require fresh approval. Git hooks do not run during worktree creation.

## If cleanup fails

When removing the worktree, you can run or skip teardown. Setup and teardown have separate approvals. Cleanup commands run in order in separate shells with one minute for the whole list.

A failure stops cleanup and leaves the folder in place. Check the error before deciding whether to keep the folder or remove it without another attempt. Retrying the archive does not repeat a cleanup that already started.
