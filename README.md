# Gomsoon

Desktop and mobile client for running local AI coding agents (Claude Code, Codex, Gemini CLI, and Antigravity) from macOS and Android.

## Packages

| Package | Description |
| --- | --- |
| `packages/protocol` | Shared TypeScript types and Zod schemas |
| `packages/daemon` | Local HTTP and WebSocket daemon for agent providers, sessions, terminals, and state sync |
| `packages/relay` | WebSocket relay for encrypted remote connections |
| `packages/web` | Shared React UI built with Vite |
| `packages/desktop` | Electron macOS app |
| `packages/mobile` | Capacitor mobile wrapper |
| `packages/plugin-sdk` | Types, a guide and examples for plugins |
| `packages/website` | The gomsoon.com homepage, a static Astro site |

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## Docs

- [MVP spec](docs/SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Writing a plugin](packages/plugin-sdk/README.md)
- [Contributing](CONTRIBUTING.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
