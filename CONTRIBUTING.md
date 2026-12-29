# Contributing

## Setup

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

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
