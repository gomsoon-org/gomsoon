# iPhone store worksheet for owner review

Draft for [#244](https://github.com/gomsoon-org/gomsoon/issues/244) at `10b57ac`, 29 December 2026. No availability announcement. **Hold submission.** Reconcile the shipping archive, service records and review environment in #245. Nothing here authorizes a store edit, an upload or access to a personal Mac.

## English product page

| Field | Proposed value |
| --- | --- |
| Name | Gomsoon |
| Subtitle | Control coding agents on Mac |
| Price | Free |
| Primary category | Developer Tools |
| Keywords | terminal,git,diff,review,approval,workspace,remote,developer,command,shell |
| Support URL candidate | https://gomsoon.com/docs/help/ |
| Privacy Policy URL candidate | https://gomsoon.com/docs/privacy/ |

### Description

Keep a coding session going from your iPhone while your Mac does the work.

You need an Apple silicon Mac running macOS 13 or later, Gomsoon running on that Mac, and a configured coding agent. Keep the Mac awake and connected to the internet. Your AI provider may require a separate account or paid plan.

Pair with a QR code or a one-time link. Check the Mac name and fingerprint before connecting. Open a conversation, send a follow-up or attach a screenshot to show what went wrong.

Read a file diff before you decide whether to allow a command. Deny a request or allow it once. Open a terminal to run commands directly on your Mac with your Mac user's access.

Gomsoon encrypts the connection between your iPhone and Mac through a relay. Your coding agent can send prompts, files and tool output to its provider under your settings. Revoke a lost phone from Remote access on the Mac.

### Publication checks

- Verify [name and subtitle limits](https://developer.apple.com/help/app-store-connect/reference/app-information/app-information/). Check the [Mac requirements](../README.md) and [iPhone target](../packages/mobile/ios/README.md) again. The deployment floor is iOS 17. Simulator evidence below covers one runtime. No iPad or alert promise.
- Both links opened on 29 December. **Neither is cleared for submission.** Add a working owner-approved contact to troubleshooting and make support easy to find in the app. The current [data guide](../packages/website/src/guides/privacy.md) describes Android. Publish an iPhone policy covering the operator, purposes, recipients and equivalent protections, consent, retention, deletion requests and withdrawal. Link it in the app and verify both URLs signed out. See [version fields](https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information/) (“actual contact information”) and [guidelines 1.5 and 5.1](https://developer.apple.com/app-store/review/guidelines/).
- [Age questionnaire](https://developer.apple.com/help/app-store-connect/reference/app-information/age-ratings-values-and-definitions/), proposed inputs for the built-in experience. No parental controls, age assurance, ads, location sharing, social feed, dating, health/wellness, contests, gambling or loot boxes. None for profanity, fear, substances, medical information, suggestive or sexual content, nudity, violence, weapons and simulated gambling in supplied material. Hold the final frequencies until generated replies and extensions are assessed. AI interaction alone does not establish person-to-person chat. Check shared sessions for direct messaging, distribution for user-generated content and terminal, links and plugins for unrestricted browsing. Answer yes where those capabilities exist. Reassess the highest accessible content, any required age gates and regional overrides before accepting Apple's computed rating.

## Data and App Privacy answers

Apple's [collection test](https://developer.apple.com/app-store/app-privacy-details/) includes access beyond servicing a request “in real time”. Apply it to the developer and partners separately from data held only by the user. Encryption alone cannot answer that question. Sources and Apple references checked 29 December 2026.

| Path | Evidence and lifetime | Proposed answers and outstanding evidence |
| --- | --- | --- |
| iPhone | [Pairing](../packages/web/src/remote-client.ts) saves host details and a device credential in web local storage. Forget removes the host and [snapshot](../packages/web/src/remote-cache.ts). That cache holds up to 80 workspaces, 100 chat summaries including paths and titles, and 100 imported sessions. It omits message bodies. [Link handling](../packages/web/src/pairing-deeplink.ts) separately remembers up to ten used invite tokens. | Local storage alone is outside collection. No general expiry established. Verify revocation, backups and residual drafts or tokens before promising erasure. Never show a pairing link in screenshots. |
| Relay | [Noise channel](../packages/relay/src/noise/index.ts) protects content between phone and Mac. The [relay](../packages/relay/src/index.ts) observes network addresses, routing identifiers, timing and size. It maintains live routing and throttling state and logs summaries. Network quota counters roll on the next check after UTC day change. The [proxy template](../packages/relay/deploy/Caddyfile) retains IPv4 /24 and IPv6 /48 prefixes and removes headers and URI in its default log filter. This does not establish live access logging. [Container rotation](../packages/relay/deploy/compose.yaml) limits files by size and count, without a fixed retention time. [Budget](../packages/relay/src/limits.ts) can save day and month byte totals. | Obtain proxy, hosting, log and backup fields and lifetimes. Evaluate the network quota key for fraud prevention under App Functionality, including use beyond a single request. For retained device identifiers, usage or faults assess Device ID, Product Interaction and Diagnostics respectively. Classify IP use by purpose, including Coarse Location if used to infer location. Do not assume anonymous data from aggregate counters. |
| Mac and providers | [Pairing store](../packages/daemon/src/relay/pairing-store.ts) keeps device authorization beyond the one-use offer. Revoke access separately from deleting history. [Archive](../packages/website/src/guides/archives.md) allows restore. [Attachment cleanup](../packages/daemon/src/attachments/store.ts) targets unreferenced uploads or missing-chat directories older than 24 hours on sweep. Referenced files can remain with the chat. Commands can create independent copies. | The Mac decrypts requests. A CLI can pass prior history, code, attachments and tool results to a selected AI service. Identify each partner versus independently chosen service and obtain retention, training, deletion and consent terms. For retained data assess Emails or Text Messages for correspondence, Photos or Videos, Audio Data, Other User Content for files, prompts and shell output, and User ID for account keys. |
| Sharing and updates | [Invited members](../packages/website/src/guides/privacy.md) can see retained history and permitted files. [Mac CLI updates](../packages/daemon/src/providers/cli-updates.ts) can trigger version checks and installs. The [APK updater](../packages/web/src/lib/app-update.ts) is Android-gated. | Check member access after removal, independent copies, registry requests and vendor logs. Verify no APK request or install prompt on iPhone. |
| Extensions | [App plugins](../packages/web/src/plugins/app/runtime.ts) can execute client code. Host plugins have Mac access. [Install counting](../packages/website/src/guides/plugins.md) uses a salted network and plugin fingerprint for hourly deduplication and keeps daily totals. | Verify reachable installs, origin of requests, fingerprint expiry, logs, plugin recipients and access to local data. Assess Product Interaction for usage measurement and identifiers where linkable. Review under 4.7 before enabling review access. |
| Push | [Platform gate](../packages/web/src/lib/phone-platform.ts) and [native dependencies](../packages/mobile/ios/App/Podfile.lock) show no iPhone push integration at this revision. The [Android path](../packages/relay/src/push.ts) forwards a token and encrypted data through FCM. Delivery services observe timing and size. | Reopen for #240 and #241. Trace registration through the Mac, relay and actual gateway to APNs. Check Device ID for retained push tokens, linkability, payloads, expiry, retries, cancellation, opt-out and revocation. Verify generic locked previews in #245. Do not assign Android data practices to iPhone. |

**Form hold.** Do not select Data Not Collected without that evidence. For each qualifying type select App Functionality for delivery or authorization, Analytics for measured use where applicable and any other verified purposes. Treat identifiers or content tied to a device, account or person as linked unless de-identified before collection with no relinking. Provisional tracking answer is No for the examined core flow. Check all SDKs, extensions and partners for cross-company ad targeting, measurement or broker sharing before finalizing. Document third-party AI sharing and obtain explicit permission before sending personal data. Hold any unresolved answer for the owner.

## Binary checks

- [Info.plist](../packages/mobile/ios/App/App/Info.plist) explains camera for QR or photos and microphone for video audio. Test denied access and pasted links. Exercise selected Photos and Files, cancellation and [user-triggered image paste](../packages/mobile/ios/App/App/ClipboardImagePlugin.swift). No broad photo library purpose string observed. Check actual picker prompts, limited access, paste refusal and optional system notifications on the candidate.
- Pod lock lists Capacitor and CapacitorCordova 7.6.11 and CapacitorApp 7.1.2. In the #239 Debug simulator bundle, recursive inspection found only Capacitor and Cordova framework PrivacyInfo.xcprivacy files. Both report tracking false and empty domains, collection and accessed API lists. No separate app or CapacitorApp manifest observed. [Apple lists Capacitor](https://developer.apple.com/support/third-party-SDK-requirements/). Generate the archive privacy report, inventory embedded SDKs and bundled JavaScript, verify applicable signatures and [manifest](https://developer.apple.com/documentation/bundleresources/privacy-manifest-files) coverage. Audit required-reason APIs including defaults, timestamps and disk space against actual calls. Resolve missing declarations or invalid reasons before upload.
- [Export worksheet](../packages/mobile/ios/TESTFLIGHT.md) and [bundled libraries](../packages/relay/package.json) show encryption beyond system TLS. Answer encryption present. Noise NK uses X25519, ChaCha20-Poly1305 and SHA-256. Have the owner classify standard versus proprietary or non-standard implementations, exemption eligibility, distribution territories including France, reporting and required documents under [Apple's questions](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/). Leave ITSAppUsesNonExemptEncryption and any approval code unresolved pending that determination.

## Screenshot rehearsal and reviewer handoff

Use the [simulator build steps and Alpha/Beta fixture](../packages/mobile/ios/README.md) with a fresh disposable home, account discovery off, a loopback relay and scripted provider. Use synthetic files and neutral project names. Never use a personal host. Pair privately, close the pairing sheet and wait for sync. Set UDID to the dedicated simulator.

1. Open a chat with a concrete follow-up and a sample reply. Lead with the ongoing task.
2. Tap the change count and show a small readable before/after diff.
3. Return to chat and request a harmless read of the sample file. Show the permission card before deciding. Optionally show the sample image draft after the picker closes.
4. For each stable view run `xcrun simctl io "$UDID" screenshot chat.png` with a distinct filename, then `sips -g pixelWidth -g pixelHeight chat.png`. Check [Apple's sizes](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) including “1320 x 2868 pixels” in portrait. Inspect at full size for blank frames, clipping, keyboard, paths, hostnames, real identifiers, account details and third-party marks. Discard unsafe frames and recapture on the final build. Keep images outside Git.

### Rehearsal record, 29 December 2026

An iPhone SE (3rd generation) simulator running iOS 27.2 and the #238 Debug build paired with a disposable Mac daemon over loopback. Captured the pairing landing screen, a scripted in-progress Alpha chat and the one-file diff for note.txt. Visually checked the 750 x 1334 PNGs for the synthetic prompt and one removed and one added line. These are rehearsal frames only. On iPhone 17 Pro Max the 1320 x 2868 captures had a blank web view. Discarded them. Require a working large-screen run and new captures on the release candidate in #245. Approval and attachment frames remain planned.

### Private App Review notes template

Gomsoon is an iPhone client for a running Mac. The phone renders the interface and can run optional plugin JavaScript where enabled. The Mac runs the coding tools and shell. Terminal commands have the host user's access. Use only the disposable review environment provided in the private instructions.

- [ ] Owner and #243 operator supply an isolated resettable host, a working private pairing route, fresh access after expiry, a help contact and a reset method. Keep these available throughout review. Resolve [remote access and extension risks](iphone-review.md) first.
- [ ] Replay from a clean install. Pair, match the fingerprint, open Alpha, send a sample question, leave and reconnect. Check the reply appears once.
- [ ] Read the diff, deny one request and allow another once. Show the terminal reading the fixture. Attach a sample image and open a supported reply. Test alerts only if included.
- [ ] Verify isolation, revoke access, reject the old credential, reset and replay. Record build, runtime, results and any unavailable steps privately.
- [ ] In #245 compare final screens, links, permissions and disclosures to the archive. Batch TestFlight install and upgrade, live camera and locked notification delivery and routing there. Owner reviews all materials before any submission.
