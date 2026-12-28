---
title: "Schedule and plugin commands"
intro: "Check a schedule before running it and review a plugin update before applying a specific commit."
order: 102
---

## Run a saved job

```sh
gomsoon schedule list
```

Choose a schedule ID and check the folder, prompt and permissions in the app. `gomsoon schedule run-once "$SCHEDULE_ID"` starts real work, including for a paused schedule. It counts toward the run limit. Check [run history](/docs/schedules/) for the result.

## Find a plugin problem

```sh
gomsoon plugin list
gomsoon plugin logs "$PLUGIN_ID"
```

Use the installed ID from the list. After fixing the cause, run `gomsoon plugin reload "$PLUGIN_ID"`. Use `enable` or `disable` in place of `reload` to change whether the plugin runs.

## Install or update

`gomsoon plugin install ./word-count` installs a local folder. A GitHub source uses `owner/repository` instead. Installing from the terminal leaves the global switch unchanged. Check **Settings → Plugins → Run plugins** before testing. Review the code and build steps first. They run with your user’s access.

For a GitHub plugin, run `gomsoon plugin update "$PLUGIN_ID"` to check the proposed revision. Review the changes, then pass that exact commit with `--apply`.

```sh
gomsoon plugin update "$PLUGIN_ID" --apply "$COMMIT"
```

`gomsoon plugin remove "$PLUGIN_ID"` also deletes its stored documents. Disable it instead if you may need that data later.
