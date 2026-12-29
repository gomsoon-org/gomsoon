# Send one iPhone build to the owner

Use a private Mac and Xcode Organizer. There is no CI upload step. Keep
account details, pairing links, signing material, archives, screenshots and
distribution logs out of the repository, issue tracker and shared logs.

## Before changing anything at Apple

1. Match the Apple Developer team, Xcode account and App Store Connect
   Account Holder. Check membership, pending agreements and the Free Apps
   Agreement. Stop for owner action if Apple requires acceptance.
2. Look up the explicit App ID and iOS app record for `com.gomsoon.app`.
   Match the target, Capacitor config and app record. Check the signing
   identity and provisioning profile locally. If anything is missing, list
   each proposed registration, signing change and record field privately.
   Never replace an existing app, revoke a certificate or pick a new ID on
   a name conflict.
3. Review app access and **every** internal group, including App Store
   Connect Users. Check automatic distribution and individual assignments.
   Internal-only uploads can still reach other internal users. Stop if
   anyone else could receive this build. Plan limited app access, one
   Account Holder tester and manual build assignment.
4. Review [export questions](https://developer.apple.com/help/app-store-connect/reference/app-information/export-compliance-documentation-for-encryption/)
   against the actual bundle. The remote client includes a Noise channel
   with X25519, ChaCha20-Poly1305 and SHA-256 via bundled libraries. Do
   not claim OS-only encryption. Check the algorithm classification,
   exemptions, countries and any documentation with the owner. Leave
   unresolved answers unset.
5. Use one release operator. Check TestFlight build uploads, including
   processing and failed attempts, and the private release log. Reserve
   the next integer above both maxima (start at 1 for empty histories).
   Record the commit, version, number and state privately. Show the owner
   the team, app, proposed changes, answers, build and sole recipient.
   **Wait for approval before any Apple write**, including automatic
   provisioning. If a value changes, stop and obtain revised approval.

## Archive and inspect

Use a clean checkout of the approved commit. Follow the [build steps](README.md)
through sync. Test a Release simulator build against an isolated Mac workspace.
Pair, send a message, verify the reply, terminate the app and reopen it.
Check that the same conversation returns once. Stop on failure.

After approval, register only missing approved resources. Recheck app access
and automatic groups after creation. Set TEAM privately to the approved team
ID and BUILD to the reserved integer. Run in `packages/mobile/ios/App` with
shell tracing off. Keep the output directory private and outside the checkout.

```sh
(
  set -eu
  umask 077
  : "${TEAM:?set the approved team}" "${BUILD:?set the reserved number}"
  case "$BUILD" in 0*|*[!0-9]*) exit 1 ;; esac
  out=$(mktemp -d "$HOME/Gomsoon-iOS-$BUILD.XXXXXXXX")
  archive="$out/Gomsoon.xcarchive"
  xcodebuild -workspace App.xcworkspace -scheme App -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive" \
    DEVELOPMENT_TEAM="$TEAM" CURRENT_PROJECT_VERSION="$BUILD" archive \
    >"$out/archive.log" 2>&1
  app="$archive/Products/Applications/App.app"
  codesign --verify --deep --strict "$app"
  test "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" = com.gomsoon.app
  test "$(plutil -extract CFBundleVersion raw "$app/Info.plist")" = "$BUILD"
  plutil -extract CFBundleShortVersionString raw "$app/Info.plist"
  open "$archive"
)
```

The command does not request provisioning updates. If a profile is missing,
stop and review the specific signing changes before using Xcode to provision.
Inspect the archive team, signing certificate, profile, version and build
against the approval. A simulator build or unsigned archive cannot be used.
Keep the archive for recovery. Record its path privately.

## Upload once and check access

1. Recheck the reserved number and approval immediately before upload.
   In Organizer select the archive, then Distribute App and **TestFlight
   Internal Only**. Review signing and the final number. Stop if Xcode
   would renumber the build or the internal-only restriction is missing.
   Upload once. Do not use App Review, external groups or public links.
2. On timeout or interruption, look up this exact version and number in
   App Store Connect before retrying. If processing or accepted, resume
   monitoring it. If uncertain, wait. Retry the same archive only after
   confirming no upload was received. For a failed processed build or a
   changed binary, fix the cause and reserve a new approved number.
3. Wait for processing and resolve only approved compliance questions.
   Verify the Internal marker. In TestFlight select the [internal group](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/)
   with automatic distribution off. Assign only this build and only the
   approved owner. Check all groups and individual testers again. Record
   processing status, availability to the owner and time. An upload receipt
   alone does not establish availability. If access is wrong, halt delivery
   and have the owner remove access or expire the build immediately.
4. Repeat from preflight for each update. In TestFlight open Gomsoon and
   choose Send Beta Feedback. Include the build number, iOS version, steps,
   expected result and actual result. Redact private text and pairing data
   from screenshots. Installation, upgrade and live camera checks belong
   to [#245](https://github.com/gomsoon-org/gomsoon/issues/245).
