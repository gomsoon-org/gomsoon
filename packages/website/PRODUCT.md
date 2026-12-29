# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Delegated. Astro, built to static files, inside the main repository as `packages/website`.

## Users

Developers who already use AI coding tools such as Claude Code or Codex and want to run several of them, for longer, without sitting at the desk.

## Product Purpose

Gomsoon is a Mac app and an Android app for running Claude Code, Codex, Antigravity and Gemini CLI side by side. The site exists so that people and AI search tools can find Gomsoon, understand at once what it is, and download it or open its repository.

## Positioning

Lead with a developer running coding agents on a Mac and continuing the same chat on Android. Show experimental project sharing between trusted Macs separately. Each member can use a separate Codex sign-in on the host. Explain the signaling requirement and trust boundary. For private work, show account priority, quota history, automatic fallback and waiting for reset. Link directly to setup guides.

## Capabilities and Constraints

- The Mac app needs Apple silicon and macOS 13 or later. The Android app needs Android 7 or later.
- Agents run on the user's Mac, and the Mac has to be awake.
- Phones pair with a QR code over an end-to-end encrypted relay. Supported Android phones can opt in to notifications.
- Antigravity supports the default CLI login and additional personal Google accounts. Account switches carry recent chat context into a new session.
- Plugins run with the user's access. They are not sandboxed.
- Public downloads cover macOS and Android. Do not advertise private builds.
- `docs/SPEC.md` and the release notes are the sources for every claim on the site.

## Brand Commitments

- The name is Gomsoon. The mark is the bear in `assets/app-icon.svg`.
- The site is in English.
- The site describes Gomsoon only. It names no other app of the same kind.

## Evidence on Hand

- Screenshots of the real app with sample projects, in `src/assets/screens`.
- Releases and source code on GitHub.
- There are no testimonials, user numbers, benchmarks or press. Do not invent any.

## Product Principles

- Show every feature that has shipped, and nothing that has not.
- Say limits as plainly as features.
- Update the site in the same change that ships a feature.
