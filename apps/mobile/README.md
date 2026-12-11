# OpenBots for iPhone and iPad

Expo SDK 55 / React Native companion to the OpenBots server. The app lives in the pnpm workspace and uses the existing API client, event/widget schemas, avatars and Noise tunnel. Requires iOS 17 or later. No analytics or crash collection is configured.

## Run

From the repository root, using Node 24 and the pinned pnpm version:

```sh
pnpm install --frozen-lockfile
pnpm --filter @openbots/mobile prebuild
pnpm --filter @openbots/mobile ios
pnpm --filter @openbots/mobile dev
```

Use a development build, not Expo Go: the shared push-key module and Notification Service Extension are native targets. `ios/` is generated and ignored. `expo prebuild --platform ios --no-install` regenerates it without running CocoaPods. Full compilation needs a working Xcode installation, an installed iOS SDK and CocoaPods. Physical-device builds also need Apple provisioning for the app and extension.

Choose **Scan a QR code** to open the camera: pairing codes open pairing confirmation, and plain HTTPS server-origin codes prefill the sign-in form. Scanning a server URL does not bypass authentication. Choose **Enter manually** to type the server URL. The simulator cannot scan a physical QR code; use a pasted pairing link or enter the URL there.

Connect by scanning or pasting a five-minute pairing link from the desktop/server, or sign in to an HTTPS server with email/password. Password sign-in creates a one-use device pairing and discards the temporary session. API-key connection is also available, but push requires a paired device. Public and local direct URLs require HTTPS; private servers can use the encrypted relay without opening inbound ports.

### Shared relay

The default shared relay is **https://openbots-relay.fly.dev**. Encrypted tunnels use its WebSocket endpoint, `wss://openbots-relay.fly.dev`; this is not an OpenBots server address to enter in the sign-in form.

Pairing codes without a relay use this default, and previously paired hosts without a saved relay can fall back to it when direct HTTPS is unavailable. A custom relay explicitly included in a pairing code always takes precedence. The pairing confirmation shows the selected relay. Pinned server keys and device keys are still required; plain URL/API-key connections remain direct-only.

The host must register with the same relay. Configure the OpenBots server with:

```sh
OPENBOTS_RELAY_URL=wss://openbots-relay.fly.dev
```

Restart the server after configuring it, then generate a fresh pairing code. The iOS default does not configure or register the host automatically. Direct HTTPS remains preferred when reachable; relay traffic is encrypted end-to-end using the paired server key.

`EXPO_PUBLIC_OPENBOTS_CLOUD_URL` configures the managed-account sign-in destination. That option is disabled when unset. No hosted service URL is assumed.

With it set, the welcome screen offers "Sign in to OpenBots Cloud" beside pairing, when that server says `appSignIn` in its capabilities (the managed service does; a self-hosted server does not, and the card stays hidden). It opens the hosted sign-in in an authentication session (`expo-web-browser`), where the person signs in or up and confirms; the session ends at `openbots://app-sign-in`, and the app trades the one-time code, with the PKCE verifier only it holds, at `POST /api/v1/app-sign-in/pair` for its own device key (`src/api/cloud-sign-in.ts`). The key is in the Keychain like a paired one, Devices on the web revokes it, and Settings signs out (which revokes it too). A revoked key makes the app forget the account and say so.

Native Sign in with Apple is off unless the build sets `OPENBOTS_IOS_APPLE_SIGN_IN=1`, which adds the Sign in with Apple entitlement (the App ID needs that capability first) and the `expo-apple-authentication` plugin. The button then shows only when OpenBots Cloud says `nativeAppleSignIn` (the server has `APPLE_APP_BUNDLE_ID` and the other Apple settings) and the device supports it. Without either, Apple is still offered in the browser sign-in when the server has it.

### Clean release builds (no developer tools)

Development builds intentionally include Expo's launcher, floating Tools button, source explorer and developer menu. Release builds omit that development UI and bundle JavaScript into the app, so they do not need Metro.

To build and run the clean experience locally, from the repository root:

```sh
pnpm --filter @openbots/mobile ios:release --device YOUR_SIMULATOR_UUID
```

This replaces the development build on the selected simulator with a Release build. Use `pnpm --filter @openbots/mobile ios` to return to development mode.

For EAS builds, run these from `apps/mobile` with EAS CLI installed and configured:

```sh
eas build --platform ios --profile simulator-release # clean simulator .app
eas build --platform ios --profile preview           # TestFlight
eas build --platform ios --profile production        # App Store release
```

The release profiles explicitly disable `developmentClient`. Store builds still require Apple signing, EAS project configuration and the release prerequisites below; a simulator build cannot be submitted to the App Store.

### EAS dependency-install failures

- **Symptom:** an EAS build fails before installing dependencies with `Failed to switch pnpm` or `Unknown system error -8`.
- **Cause:** the build image defaults to older Node and pnpm. Every profile pins Node 24.22.1 and pnpm 12.11.2 in the `base` profile of `eas.json`; keep them in line with the root Node requirement and `packageManager`.
- **Fix:** start a new build from `apps/mobile` so the updated configuration is uploaded. Signing credentials need no change.

```sh
eas build --platform ios --profile preview --clear-cache
```

### Open the workspace when building in Xcode

After generating `ios/` and installing CocoaPods, open the workspace from the repository root:

```sh
open apps/mobile/ios/OpenBots.xcworkspace
```

Do not open `OpenBots.xcodeproj` directly: it excludes the Pods project, causing missing `.modulemap` errors and `No such module 'Expo'`. Close the standalone project window and use the workspace window, which includes both **OpenBots** and **Pods** in the project navigator. Select the **OpenBots** scheme and your device, then build/run.

App icon changes require regenerating the native assets with `pnpm exec expo prebuild --platform ios` from `apps/mobile`, then rebuilding the native app; a Metro reload alone cannot update the installed icon.

### Xcode cannot find the simulator destination (exit 70)

- **Symptom:** Xcode lists only an ineligible destination, such as `iOS 26.4 is not installed`, and the build exits with 70.
- **Cause:** the iOS runtime matching Xcode's SDK is missing. The SDK and the simulator OS are separate, so do not change the deployment target or signing team.
- **Fix:** list devices with `xcrun simctl list devices available`, then build against one explicitly from the repository root. Keep simulator signing on, or secure storage breaks.

```sh
xcodebuild -workspace apps/mobile/ios/OpenBots.xcworkspace \
  -scheme OpenBots -configuration Debug -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,id=YOUR_SIMULATOR_UUID' \
  build
```

If that still fails, install the runtime (Apple silicon shown; use `-architectureVariant universal` on Intel), then pick a simulator. Without an explicit architecture variant Xcode 26.x can report `not available for download` ([developer report](https://developer.apple.com/forums/thread/812146)). If the download fails, use **Xcode → Settings → Components**. Verified with Xcode 26.4: installing the 26.4 runtime restored the existing iOS 26.2 simulator.

```sh
xcodebuild -downloadPlatform iOS -buildVersion 26.4 -architectureVariant arm64
xcrun simctl list devices available
pnpm --filter @openbots/mobile ios --device
```

## iPad workspace

The same universal Expo app runs on iPhone and iPad: there is no second app, Metro server, bundle identifier, or duplicated API/transport layer. `ios.supportsTablet` targets both device families, and `requireFullScreen: false` keeps iPad multitasking available.

- At **820pt window width and above on iPad**, a persistent 320pt sidebar shows Bots/groups, search, creation, Inbox with its pending count, and Settings. Conversations, Bot details, Artifacts and previews open alongside it using the existing routes. Deep-linked Bot/chat selections are highlighted in the shared roster.
- Below 820pt, including narrow Split View/Stage Manager windows, navigation returns to the existing native tabs and full-width conversation stack. iPhone always keeps the compact experience. Resizing a conversation does not remount its navigator or composer.
- Forms are capped at 760pt and transcript/composer content at 960pt for readability on large displays. Pairing defaults the device name to **My iPad** on tablets.

To run on an iPad simulator, use the existing Expo commands and select an iPad in the picker:

```sh
pnpm --filter @openbots/mobile ios --device
pnpm --filter @openbots/mobile dev
```

For an existing Metro session, the iPhone and iPad development clients can use the same server. Release/EAS builds use the same profiles described above. Regenerate native configuration with `pnpm --filter @openbots/mobile prebuild` when updating an older installed build.

Automated tests cover the width boundary, iPhone fallback, sidebar routing/selection, offline and onboarding gates, and keeping conversation content mounted during resizing. An Xcode Debug simulator build and installation were also verified for iPad Pro 11-inch (M5), iOS 26.4. Authenticated iPad flows, keyboard behavior and physical-device acceptance still require the checks in [DEVICE-VALIDATION.md](DEVICE-VALIDATION.md).

## Appearance

**Settings → Appearance** offers **System** (the default), **Light**, and **Dark**. The device-local choice is saved across launches independently of the selected server. System follows live device appearance changes; explicit Light/Dark overrides remain fixed. The preference updates content colors, the status bar, native UIKit controls/keyboard/sheets and the glass material's color scheme. If saving fails, the previous choice stays active and Settings reports the error.

## Included

- QR, custom-scheme and universal-link pairing; multiple saved hosts; independent Keychain credentials; revocable device registration.
- Direct HTTPS with encrypted relay fallback and pinned Noise keys; authenticated REST, realtime subscriptions and binary preview sockets.
- Bots, pinning, new Bots and groups, group membership, native FlashList transcripts, streaming markdown, threads, reactions, photos/files, mentions and native keyboard dictation.
- Native approval, question, sign-in and Routine widgets; Inbox scans all chat pages and groups, with a pending count.
- Bot activity, Routine controls, read-only About, image/text/HTML/PDF Artifacts and view-only noVNC preview. WebViews receive no owner key; preview has a single allowlisted socket and Artifacts cannot access the network or app bridge.
- SQLite roster/transcript snapshots, per-host cache isolation, reconnect resync, socket teardown in background, and Face ID/passcode lock on launch and after five minutes away.
- Direct APNs registration, encrypted notification decryption in Swift, exact conversation/thread links and authenticated approval actions; cached Bot avatar attachments.
- EAS development/simulator/TestFlight/production profiles and a `v*` release workflow. OTA is enabled only when an EAS project ID is configured, with runtime version pinned to the native app version.

## Validate

```sh
pnpm --filter @openbots/mobile test       # Vitest logic/integration + native RNTL components
pnpm --filter @openbots/mobile typecheck
pnpm --filter @openbots/mobile lint
pnpm --filter @openbots/mobile check:sdk
pnpm --filter @openbots/mobile build      # noVNC bundle, Metro export, Hermes bytecode
```

When mobile or shared dependencies change, PR CI runs a separately named **iOS unit tests and bundle** job with SDK compatibility, typecheck, lint, Vitest logic/integration tests, Jest native component tests, and the iOS/Hermes export on Linux. General CI excludes mobile lint, typechecking, tests and builds to avoid duplication. The local workspace-wide `pnpm test` still includes both mobile suites. These are automated JavaScript/component checks, not a native Xcode or physical-device test run.

Tests exercise real encrypted tunnel HTTP, native fetch-stream compatibility, pairing/sign-in, credential origin isolation, cache/lifecycle races, transcript delta gaps and resync pagination, widget actions/composer, push encryption and routing, native target generation/autolinking, and the preview bridge. They do not establish device frame rate, APNs delivery, WKWebView rendering or App Store acceptance.

The development-only `/dev/transcript-spike` route provides 500 messages with replayed markdown deltas for the M0 hardware gate. Maestro flows live in `maestro/`. Run the performance and push checks in [DEVICE-VALIDATION.md](DEVICE-VALIDATION.md) on an iPhone 12 and a signed physical device before external TestFlight. The M0 gate remains open until those checks pass.

## Release configuration

See `.github/workflows/release-mobile.yml` and `eas.json`. Configure an EAS project, Apple app/team identifiers, App Store Connect credentials, and provisioning for `dev.openbots.mobile` plus `dev.openbots.mobile.notifications` (or your configured bundle prefix). The plugin supplies EAS extension metadata and shared Keychain/App Group entitlements. Configure the associated-domain file on `openbots.dev` for your team and app ID before relying on universal links; QR scans and the custom scheme work independently.

Tagged CI releases derive their version from the Git tag and stamp the root, desktop and mobile packages in the build checkout before Expo export and EAS upload. No version-bump commit is required. The iOS release workflow runs only on version-tag pushes, not PRs, branch pushes or manual dispatch. With signing configured, a tag builds through EAS and submits to TestFlight. Local builds use the committed package version; for a versioned local build, run `node scripts/release-version.mjs stamp vX.Y.Z` from the repository root in a disposable checkout first. Release build numbers come from the workflow run and attempt. Missing release credentials produce only a JavaScript export; a partially configured signing environment fails rather than implying a signed build. No upload or submission happens during local development.

Liquid Glass details and remaining release work are in [iOS app notes](../../docs/plans/IOS_APP_NOTES.md).
