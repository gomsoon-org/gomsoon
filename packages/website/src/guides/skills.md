---
title: "Skills and file mentions"
intro: "Include a reusable instruction or a file path in a prompt without leaving the chat composer."
order: 53
---

## Start with a slash

Type `/` and part of a name. The suggestions depend on the current provider and the personal and project skills it can see. Pick an entry, then type any arguments on the same line.

For several skills, put each on its own line and leave a blank line before the shared task. Codex receives selected skills with a dollar sign. Commands and the other providers keep the slash.

## Point to the right file

Type `@` and part of a path. Results come from the chat’s working folder, so check the selected branch if two checkouts contain similar files.

Hidden folders, links and common build directories are skipped. Search returns up to 50 matches from the first 600 directories and 20,000 entries. If a file is missing, give its exact relative path and ask the agent to confirm it can read it before making changes.

For past messages or preferences, use [Command K](/docs/search/).
