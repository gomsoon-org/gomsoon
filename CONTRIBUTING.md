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
