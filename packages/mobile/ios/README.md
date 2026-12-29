# iPhone development

Target iPhone on iOS 17 or later. The deployment floor applies to the app and
the local pods. The simulator configuration tested here is iOS 27.2 with
Xcode 27.2 and CocoaPods 1.17.0. Earlier runtimes are not verified.

From the repository root on a Mac with Node 22, pnpm 12.21.0, CocoaPods and
an iPhone simulator installed, run:

```sh
pnpm install --frozen-lockfile
pnpm --filter '@gomsoon/web...' build
pnpm --filter @gomsoon/mobile sync:ios
cd packages/mobile/ios/App
xcrun simctl list devices available
# Set UDID to an iPhone simulator identifier from the list.
xcodebuild -workspace App.xcworkspace -scheme App -configuration Debug \
  -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath ../DerivedData build
xcrun simctl bootstatus "$UDID" -b
xcrun simctl install "$UDID" ../DerivedData/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$UDID" com.gomsoon.app
```

Rebuild the web client and sync again after web changes. Use the workspace,
which includes the Capacitor and App pods. No developer team is needed for
the simulator. Do not check generated web assets or pairing links into Git.

## Pair and resume

On the Mac open Settings → Remote access. Open the one-time link on the
phone and check the Mac name, relay and fingerprint before confirming.
Alternatively tap Pair with Mac and scan the code or paste the link.
If camera access is off, tap Paste a link instead. Use an isolated workspace
for testing. Send a prompt, compare the streamed response on the Mac,
then background and reopen the phone app. Interrupt the relay and restore
it, then relaunch and check that the conversation appears once. Revoke the
phone on the Mac and verify that it cannot reconnect.

The simulator can exercise the scanner with a sample frame. Live camera,
installation through TestFlight and lock-screen delivery need hardware
and are tracked separately in #245. Android APK installation and Android
push are unavailable on iPhone.

## Check attachments in Simulator

In a private chat, enter a draft and tap +. Choose Photos or Files, cancel,
then select a sample photo and a text file. Check the draft and thumbnail.
Copy a PNG screenshot or JPEG, tap + → Paste image and allow the paste.
Repeat with paste denied and with a file larger than 50 MiB. Check that the
draft remains editable and that removing a failed file lets you send.

Interrupt the connection during upload and reconnect. Check the Mac for
one message with the expected files. Open a linked image and text document
from the reply, then try an unsupported file and a link to a hidden file.
Both must fail without showing the file contents.

## Review changes and control a Mac

Use two disposable workspaces, Alpha and Beta, on a test daemon. Give each
a chat. In Alpha, commit a file containing `before` and change it to `after`.
Use a test provider that requests permission for a command and records each
decision. The paired-device test in `packages/daemon/src/relay/relay.test.ts`
includes such a provider. Use a relay you can stop without affecting others.

1. Open Alpha in portrait. Tap the change count in the header. Check both
   lines of the diff, then go back to chat. Choose **Allow once** and
   **Deny** on separate requests and check the two replies.
2. Stop the relay with a third request visible. Deny it on the Mac and tap
   **Allow once** on the offline phone. Restart the relay at the same address.
   The card should disappear and the provider should record only the denial.
3. Open **Terminal** from the chat menu. Run `echo alpha >> proof` and
   `stty size`. Rotate the phone and check the new size on the Mac. Stop
   the relay, type `echo offline >> proof`, reconnect and run
   `echo back >> proof`. Alpha's file should contain only `alpha` and
   `back`, once each, even though the terminal redraws earlier output.
4. Switch to Beta's chat and open its terminal. Run `echo beta >> proof`.
   Check both files on the Mac. Only Beta should have gained a line.
5. Check that edits to the phone's daemon settings cannot change the Mac.
   Revoke the phone with Beta open. Try another append and relaunch the app.
   Both files must remain unchanged. If this was the last device, open a new
   pairing offer on the Mac to bring the relay route back online. The old
   pairing must still fail.

The simulator run for #238 used an iPhone SE (3rd generation), iOS 27.2,
a local relay, a Mac daemon, a scripted provider and real shells. Terminal
sizes depend on the device, orientation and keyboard. Check for a change
instead of requiring a fixed number of rows.

## Owner-only TestFlight delivery

Use the [manual release checklist](TESTFLIGHT.md) for every build. A merge
does not deliver an iPhone build.

## Private alerts

The app uses the existing phone registration endpoint. Tokens prefixed
with `apns-dev:` use the sandbox (development signing), and `apns:` uses
production (distribution signing). The relay must support these prefixes before enabling push
on a distributed build. Android tokens continue through FCM. The iPhone
keeps a per-pairing AES key in the device-only unlocked Keychain and
opens the encrypted target on tap. No notification action accepts requests.

Run `node packages/mobile/ios/check-push.mjs` from the root after building
to test the Mac sender, loopback relay, fake Apple endpoint and Swift decoder.
An optional output filename saves a synthetic payload for
`xcrun simctl push "$UDID" com.gomsoon.app sample.apns`. The fixture key is
discarded, so this tests the stale-key path, not successful delivery.
Simulator injection bypasses the Apple service.

Before using real credentials, obtain owner approval for the Apple capability,
profiles, key and relay changes. Check the signed app with
`codesign -d --entitlements :- "$app"` and match `aps-environment` against
the embedded provisioning profile. The simulator uses simulated entitlements.
The relay reads an optional JSON file at `GOMSOON_RELAY_APNS_CREDENTIALS_FILE`
(Compose mounts `secrets/apns.json`) with string fields `keyId`, `teamId`
and `privateKey` (PEM). Keep it outside version control. Without it Apple
delivery is unavailable. Validate locked-device delivery separately in #245.

## Reconcile notifications across phones

A foreground banner and a tap each need a live check with the paired Mac.
The phone snapshots delivered notifications before reading its own active IDs
from the Mac. It removes stale and duplicate copies on foreground or reconnect.
Opening an active ID claims it across phones without approving a request.
An older Mac without active IDs cannot validate a tap. Update the Mac first.

Run `pnpm --filter @gomsoon/daemon exec vitest run src/notifications` and
`pnpm --filter @gomsoon/web exec vitest run src/notifications/phone.test.ts`.
For the simulator check, pair two separate installs to an isolated daemon.
With synthetic registrations enable completion alerts on just one phone.
Reconnect both and compare their choices. Resolve a request while one is
offline and replay the old alert. It must not navigate after reconnect or
after pairing again. A generic system alert may remain while suspended
until the next foreground reconciliation. Live APNs delivery is tracked in #245.
