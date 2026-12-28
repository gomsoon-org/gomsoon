---
title: "Diffs and terminals"
intro: "Inspect changes in the checkout where an agent worked, then run a check yourself on your Mac or phone."
order: 44
---

## Choose the right diff

Open the chat under the branch you want to check. Look at uncommitted changes to see the current edits. If the agent already committed its work, switch to the branch diff before assuming nothing changed.

![Changes to a test file shown in the Android diff viewer](../assets/screens/m-diff.webp)

## Check from a terminal

Open a terminal beside the chat. These commands show where you are, which branch is active and what Git sees. They do not change files.

```sh
pwd
git status --short --branch
git diff --stat
```

A clean working tree and an empty unstaged diff can still mean the branch contains commits. Check the branch view before reporting a missing change.

## Move to Android

Open the same terminal on your [paired phone](/docs/android/). The device in control determines its size. Tap **Use here** to take over the display on another device.

![An open terminal on a paired Android phone](../assets/screens/m-term.webp)

This is the same shell on your Mac. Check the current command before typing. Closing the terminal can stop a process running in it.
