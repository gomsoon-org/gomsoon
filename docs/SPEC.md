# Gomsoon v0.1 spec

## Stack

- Runtime: Node 22+, TypeScript, pnpm workspaces
- UI: React + Vite (`packages/web`)
- Desktop: Electron for macOS (signed DMG and ZIP on GitHub Releases)
- Mobile: Capacitor for Android APK (GitHub Releases in v0.1; Google Play and App Store later)
- Remote access: End-to-end encrypted WebSocket relay (`packages/relay`, Noise_NK X25519 + ChaCha20-Poly1305) with QR pairing
- Local data directory: `~/.gomsoon`

## v0.1 scope

1. Local daemon and provider adapters for Claude Code, Codex, and Gemini CLI, with dynamic model listing from each CLI, per-provider environment variables, `appendSystemPrompt`, and agent profiles.
2. Native session discovery and bulk import of active sessions from `~/.claude`, `~/.codex`, and `~/.gemini/antigravity-cli`.
3. Server-synced sidebar state (project order, workspace order, pinned workspaces, and visibility toggles) shared across desktop and mobile.
4. Workspace chat view with streaming output, tool call display, permission prompts, git diff viewer, and an embedded PTY terminal.
5. Settings page with keyword search.
6. End-to-end encrypted relay pairing via QR code with automatic reconnect after sleep or reboot. Paired devices run agents, approve permissions, read diffs, and use terminals; API keys, provider accounts, profiles, daemon settings, and pairing are managed only on the Mac.
7. macOS DMG and Android APK release builds.
8. Several subscription accounts per provider in one priority order. When an account reaches its quota or its login expires, the turn continues on the next account. When every usable account is out of quota, the turn waits for the earliest reset and resumes. Fallback and waiting can each be turned off per provider.

## Later milestones

- Local Wi-Fi (LAN) and direct HTTPS/WSS URL connections without relay
- Extension and plugin support
- MCP server injection for running agents
- Multi-host connections
- Windows and Linux desktop builds
- Google Play and Apple App Store releases
