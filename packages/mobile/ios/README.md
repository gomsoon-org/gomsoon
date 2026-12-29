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
