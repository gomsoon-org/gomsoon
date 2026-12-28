---
title: "CLI setup and output"
intro: "Run the local Gomsoon command on your Mac, check the daemon connection and choose an output format for scripts."
order: 100
---

## Check the installation

Open Gomsoon once. The daemon writes the command into the bin directory of its data folder each time it starts. With the default location, run:

```sh
~/.gomsoon/bin/gomsoon chat list
```

Look for rows with a chat ID, status, provider and title. `No chats.` is a successful response. If the shell cannot find the short command, add the directory to the current shell’s path.

```sh
export PATH="${GOMSOON_HOME:-$HOME/.gomsoon}/bin:$PATH"
gomsoon provider models
```

## Select the local daemon

`GOMSOON_HOME` selects the data directory. By default this is `~/.gomsoon`. The CLI reads the saved port from `daemon.json`. An explicit `GOMSOON_PORT` takes precedence. If the command reports that Gomsoon is not running, open the app and check those overrides.

## Use scripts

Chat and provider commands accept `--json`. The schedule and plugin commands below use text output. Exit code `0` means the request succeeded, `1` indicates a failure and `2` means the arguments did not match the command.

A successful start does not mean an agent finished. Follow the returned ID with [chat inspect](/docs/cli-chats/). See [schedules and plugins](/docs/cli-automation/) for other commands.
