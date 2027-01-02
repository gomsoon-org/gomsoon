# Contributing

## Setup

Requires Node.js 22.23.4+ and pnpm 12 (`corepack enable` or standalone pnpm).

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### Git worktrees

The root `gomsoon.json` configures Gomsoon's worktree setup runner to install
dependencies and build the shared workspace libraries (`@gomsoon/protocol`,
`@gomsoon/relay`, and `@gomsoon/plugin-sdk`) in new worktrees:

```bash
pnpm install --frozen-lockfile --prefer-offline
pnpm --filter @gomsoon/protocol --filter @gomsoon/relay --filter @gomsoon/plugin-sdk build
```

- **Prerequisites:** Node.js 22.23.4+ and pnpm 12 on `PATH`. `--prefer-offline`
  reuses packages already in the local pnpm store and falls back to the network
  for any missing packages, so an initial install or network access is needed on
  a cold machine.
- **Tracked files:** `--frozen-lockfile` ensures `pnpm-lock.yaml` and other
  tracked files are never modified.
- **Approval:** Gomsoon prompts once to approve this command list before running
  it in a new worktree. Run `pnpm build` when you also need built outputs for
  the remaining packages (`@gomsoon/web`, `@gomsoon/desktop`, `@gomsoon/website`).

## Workflow

- Open a pull request against `main`. Direct pushes to `main` are disabled.
- All pull requests are squash merged.
- CI must pass before merging.

## Commit messages

Use Conventional Commits in English, with a concise subject under 72 characters:

- `feat(daemon): add Claude CLI model discovery`
- `fix(relay): reject oversized frames`
- `docs: update local setup steps`

## License

Contributions are licensed under the [Apache License, Version 2.0](LICENSE).

## Provider chat workflows

After setup, run the offline chat suite from the repository root:

```bash
pnpm --filter @gomsoon/daemon exec vitest run src/chat/provider-workflows.test.ts
```

Use `-t OpenCode` to run just one adapter. To opt in another ACP adapter, add a
`Fixture` entry in that file. Register its local test command, declare the modes
and resume behavior you expect, and map its prompts and permission responses.
The shared cases use the chat runtime and inspect the messages sent to the CLI.

Keep results in test reports, including any optional live smoke observations.
No provider login or live check is required for release.
