# iPhone review rehearsal

[Issue #243](https://github.com/gomsoon-org/gomsoon/issues/243) · 29 December 2026 · `10b57ac`

**Internal exercise only.** Use synthetic data and a trusted operator. A phone with
a terminal has the Mac user's privileges. The [review host requirements](iphone-review.md)
still apply. No public endpoint, review account or disposable Mac was provisioned.
Do not send these local connection details to a reviewer.

## Try the sample project on iPhone

On a fresh install, tap **Try Demo** beside **Pair with Mac**. No second
device or login is needed for the sample. In Alpha, tap **Attach sample
image**, send the prefilled message and choose **Deny**. Open **Changes**
to see that nothing changed. Return to **Chat**, send again and choose
**Allow once**. Compare the two greetings in **Changes**. In **Terminal**,
tap `cat greeting.txt` to read the new greeting. **Reset** starts over.
**Exit demo** discards the exercise and returns to pairing.

The sample always proposes the same greeting edit or its reversal. The image,
answers and commands are simulated in memory. This does not demonstrate a
live provider, shell, camera, relay, push, plugin or update service.

## Record the real connection in the hardware session

In [#245](https://github.com/gomsoon-org/gomsoon/issues/245), film a physical
iPhone pairing and interacting with the Mac using a second camera. Follow
[Apple's hardware instructions](https://developer.apple.com/help/app-review/before-submitting-for-review/complete-review/).
Use isolated test data. Keep codes, links, paths, host identifiers and
notifications out of view. Show the connection, request, decision, file
change, terminal and reconnect. Revoke the device afterward. Check the
footage for secrets before sharing. Do not submit it as part of testing.

Before submission, account for each enabled feature. If live access is
needed, resolve the isolation and renewal requirements below. Neither the
sample nor footage guarantees approval.

## Instructions for the reviewer once a dedicated host is available

1. Start a new session using the private access instructions. On the iPhone
   open the fresh link, or tap **Pair with Mac** and scan the QR on a second
   display. Compare the Mac name, relay and fingerprint with the session
   details before choosing **Confirm & pair**. Cancel on a mismatch. Never
   forward the link. If pairing fails or the link is old, cancel the dialog
   and request a new link. An offline host needs to be restored first.
2. Open **Alpha** from the top-left menu. In the sample chat send
   `Review note`. Inspect the Bash request for `echo hi`. Tap **Deny**.
   Send the same message again and choose **Allow once**. The scripted
   provider reports each decision and links to **notes**. It does not run
   the command or contact an AI service. Send `hang` to try Stop.
3. Tap the change count at the top right. In **Uncommitted**, open
   `note.txt` and compare `before` with `after`. The edit is pre-seeded.
   Return to chat. Open **… → Terminal** and run `git status --short`,
   `cat note.txt` and `echo ok > proof`. Reopen the app and check that
   the chat and file persist. Switch to **Beta** to check a separate workspace.
4. Use **+** by the message box to add a synthetic text file or photo.
   Try **Paste image** with a sample screenshot. Send it and check the
   attachment and the linked note. Follow the [attachment and offline
   checks](../packages/mobile/ios/README.md) for cancellation, reconnect
   and stale decisions. Use only invented files.
5. End the session using the private reset control. Expect the previous
   connection to stop working. A new session should have the original
   edit, no proof file, no history and no installed test plugin.

## Repeat the local test

Use a new iPhone SE (3rd generation) Simulator with iOS 27.2. Follow the
[iOS build steps](../packages/mobile/ios/README.md) with that device's
UDID and run `pnpm --filter '@gomsoon/daemon...' build` as well.
Loopback here works between Simulator and its Mac. A physical phone
requires a reachable relay. Do not expose the local daemon.

- Start from the setup in the [paired device test](../packages/daemon/src/relay/relay.test.ts)
  named “runs chats, approvals, diffs, and terminals”. Keep its Git seed,
  fake CLI and disabled account discovery. Start the relay and daemon on
  IPv4 loopback in a process with a fresh HOME, TMPDIR, daemon storage and
  scanner roots. Clear inherited credentials, use a system shell and limit
  PATH to Node and system tools. Keep the process alive instead of redeeming
  its offer in the test client. Avoid prompts containing the substring
  `hang`, including `change`, unless testing interruption.
- Before starting that process, restrict outbound sockets to the two test
  ports and deny user data reads and writes except required read access to
  the clean checkout and Node runtime. Deny reads and writes to a disposable
  canary outside the workspace. Run a third loopback listener outside the
  sandbox and check it responds from outside. Never probe personal data.
- Using the local daemon API, POST each directory as `{cwd}` to
  `/api/workspaces` and POST `{workspaceId, provider: "claude", mode: "ask"}`
  to `/api/chat/sessions`. Use Alpha for the Git seed and an empty Beta.
  Open the URI from `daemon.createPairingOffer({ttlMs: 100})` with
  `simctl openurl` after expiry. Check zero paired devices. Rotate the offer
  with the default lifetime and open it the same way. Keep URIs out of
  logs, screenshots, shell history and version control.
- Repeat steps 1–4. From Terminal and a local [daemon plugin](../packages/daemon/src/plugins/plugins.e2e.test.ts)
  try reading and appending to the canary and connecting to the third
  listener. Require permission errors and unchanged contents. Run
  `pnpm --filter @gomsoon/daemon exec vitest run src/relay/relay.test.ts`
  for paired RPC denials, schedules, reconnect and route rotation.
- Revoke the device with `daemon.revokePairedDevice(device.id)`. Create an
  unused offer to keep the route available and relaunch without opening
  that offer. Check that the old client cannot send. Close both processes,
  remove the disposable storage and start again with new keys. Check the
  device list, chats, edits, schedules and plugins before pairing again.
  Delete only the simulator created for this run.

## Other controls to cover before handoff

| Control | Exercise on the dedicated host |
| --- | --- |
| Chat and workspace management | Use the sidebar to start a chat, search for the sent prompt, switch projects and archive the extra chat. Use an additional disposable Git checkout for worktrees. |
| Schedules | Open **Schedules** in the sidebar. Create a sample task for Alpha, pause it, run once, inspect the result and delete it. |
| Plugins | In Settings open Plugins. Use a reviewed local sample such as word-count. Check enable, disable and removal. Test any shipped catalog, update and client code with approved fixtures before handoff. |
| Provider and CLI controls | Supply disposable tools for each enabled provider and a safe test update source. Exercise model, effort and permission selection. Keep account management on the Mac. |
| Notifications | Use a pending permission and completed turn. Check permission denial, tap routing and revocation. Reserve live camera, TestFlight and locked-device delivery for [#245](https://github.com/gomsoon-org/gomsoon/issues/245). |

## Observed results and limits

- A new Simulator installation rejected the expired link with zero devices.
  The last outstanding invite expiring can take the route offline. We saw
  `daemon_offline` and, after rotation, an invalid or used invite message.
  A fresh link connected. The phone sent a prompt, denied a request,
  stopped a long turn and allowed a separate request initiated on the Mac.
  The phone showed both replies and the provider logged deny and allow.
- The diff showed one removal and addition. The phone shell read `after`
  and wrote `proof`. Both shell and plugin failed to read or append to
  the canary and got `EPERM` connecting to the separate live listener.
  Its positive control responded outside the sandbox. The canary was
  unchanged. The paired relay test checked 403 responses for accounts,
  onboarding, policy and daemon configuration.
- Some launches showed a persistent white screen during concurrent tests,
  including after Simulator reboot. Cause unknown. After a diagnostic
  reinstall and restoration of the original build with data retained,
  the chat returned and a further cold launch restored the same replies.
  Repeat on the release candidate before relying on recovery.
- Revocation returned true. With an unused offer active the relaunched
  client remained offline. It still showed a cached title. Recreating the
  temporary home and workspace changed the fingerprint and left zero
  devices, messages in Alpha, plugins and schedules. Only the seeded note
  remained in Alpha. A new link replaced the offline host. A photo sent
  from the new chat matched the sample PNG byte for byte on the Mac.
  The reply link opened the note showing `after`. The second device
  was revoked and the test Simulator removed.
- **Hold external review.** These probes cover specific denials in a
  trusted local exercise. No guest isolation, external lease expiry,
  self-service renewal or reset was tested. The scripted provider cannot
  demonstrate live AI, catalog installs or updates. The other controls
  above still need an approved host and full release-candidate replay.
  Never make the workstation accessible to complete this checklist.
