# Security policy

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities.

Report them privately through [GitHub Private Vulnerability Reporting](https://github.com/gomsoon-org/gomsoon/security/advisories/new).

When you report an issue, include:

- The affected component (`desktop`, `mobile`, `daemon`, `relay`, `web`, or `plugin-sdk`) and the version or commit SHA
- Steps to reproduce or a proof of concept
- The impact you saw and any suggested fix

We acknowledge reports and share updates in the private advisory thread.

## Security model and scope

Gomsoon runs a local daemon on `127.0.0.1:7420` that starts local AI coding agent CLIs and PTY terminals with your user permissions, and keeps local state and logs in `~/.gomsoon`.

### Remote access

Traffic between the Mac daemon and paired mobile clients uses end-to-end encryption with Noise_NK (X25519 and ChaCha20-Poly1305), anchored to the daemon's public key from the QR pairing flow. A paired device can run code on the Mac: it can run chats, read diffs, use terminals, and manage worktrees, schedules, and plugins. Pair only devices you control. Account management, API keys, daemon settings, login-item and Mac notification settings, and pairing endpoints stay restricted to the Mac. A paired phone can change its own push notification preferences, not those of the Mac or other phones. Push payloads are encrypted on the Mac with AES-256-GCM before the hosted relay forwards them to Firebase Cloud Messaging, even if you use your own relay.

### Agent tools and access modes

Only a settings change from the Mac or a paired device can give a chat more access. Messages and MCP agent tools cannot raise a chat's access mode. Bugs that bypass access mode boundaries, leak credentials across accounts, or weaken relay encryption are in scope.

### Plugins

Plugins' daemon processes are trusted local code that run with your full access to files, programs, and the network, so arbitrary local execution by a daemon plugin you installed and enabled is expected behavior. Client-side plugin UI (`app.tsx`) executes inside a sandboxed iframe (`sandbox="allow-scripts"`, no `allow-same-origin`) to isolate DOM/CSS and route host actions through an allowlisted `postMessage` RPC bridge once you allow the plugin on that device. Bugs that run a plugin without user approval, bypass plugin enablement checks, or bypass the web UI RPC allowlist are in scope (native mobile WebView bridge filtering is tracked separately).
