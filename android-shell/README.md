# Papilot Android shell

A Capacitor shell that loads a remote Papilot server in a fullscreen Android
WebView. The Papilot frontend is **not** bundled into the APK: the only web
assets in the app are the launcher page in `www/`, where the user enters the
server address (for example `http://192.0.2.10:7275` on a private
network; remembered in `localStorage`, auto-connected on later launches).
No server is prefilled: the list starts empty and only holds addresses the
user added. The launcher follows the system language (Chinese or English),
and a server can be saved even when its health check fails. The HTTPS
launcher checks HTTPS servers only. It warns about unencrypted
HTTP addresses and skips the mixed-content probe. If you trust the address, choose **Open anyway** to open the
server and follow its pairing instructions. This does not grant access or
bypass server authorization. The server supplies the workspace after login.

Layout:

- `../android/` — the Capacitor Android project (`ai.papilot.app`, minSdk 26).
  `MainActivity` adds fullscreen, the back key (WebView history, then an
  exit / change-server dialog), and downloads (http/https via
  `DownloadManager`, `blob:` via a WebMessage bridge). The WebMessage bridge
  validates the calling frame's actual origin and main-frame flag: only the
  launcher may replace the native server whitelist (and editing, deletion,
  or reset revokes old entries), and only the main frame of a registered
  server may save downloads. Blob decoding streams on a background worker
  with a size cap and failure cleanup. File picking comes from Capacitor's
  `BridgeWebChromeClient`.
- Only saved server origins and the local launcher can load in the main
  WebView. External web links tapped by the user open in the browser.
  Redirects to unsaved origins are blocked. HTTPS pages cannot load HTTP
  subresources.
- `www/index.html` — the launcher page.
- This folder's `package.json` — Capacitor dependencies, kept out of the root
  package so the server install stays unchanged. The generated
  `android/capacitor.settings.gradle` points into `android-shell/node_modules`,
  so install here before building.

## Build in CI / distribution

`.github/workflows/android.yml` runs on pull requests touching the shell and
on pushes to `main`, and can also be started manually (Actions → Android →
Run workflow). It runs the Android unit tests, builds the debug APK on a
GitHub runner, checks the launcher in an Android 16 emulator, and uploads
the APK as the `papilot-android-apk` workflow
artifact; it does not publish a release. The debug APK always uses the
local debug key. Never distribute it or use it to upgrade a release build.

To repeat the smoke test, install the debug APK in a fresh emulator, set
`ANDROID_SERIAL` to its emulator serial, and run `node android-shell/smoke.mjs`
from the repository root with adb on PATH. It uses a local HTTP fixture and
adb reverse. It exercises a saved server, rejected navigation, cold start,
and deletion. It does not test a physical LAN or Connect authentication.

The app version lives in two places that must stay in sync:
`android-shell/package.json` (`version`) and `android/app/build.gradle`
(`versionName`, with `versionCode` bumped for every distributed build).

## Build locally (debug APK)

Requires Node.js 24+ (Capacitor CLI), JDK 21, and the Android SDK
(platform 37.0, build-tools 37.0.0):

```sh
npm --prefix android-shell ci
npm --prefix android-shell run sync   # copies www/ + config into android/
cd android
./gradlew --no-daemon testDebugUnitTest assembleDebug
# APK: app/build/outputs/apk/debug/app-debug.apk
```

## Build locally (release APK)

Distributed APKs must be signed with the fixed Papilot key, not the
machine-local debug key: a changed signature makes Android refuse to install
over the previous version. Point the build at the keystore via environment
(the key and its password never live in the repo):

```sh
export PAPILOT_KEYSTORE=/path/to/papilot-signing.keystore
export PAPILOT_KEYSTORE_PASSWORD=...   # key password defaults to this
export PAPILOT_KEY_ALIAS=papilot       # optional, this is the default
./gradlew --no-daemon assembleRelease
# Without a configured key the release APK is unsigned.
```

On low-memory machines add `-Dorg.gradle.jvmargs=-Xmx1024m
-Dorg.gradle.workers.max=1 -Dkotlin.compiler.execution.strategy=in-process`
so the Gradle daemon is not OOM-killed mid-build. If the daemon dies with
"Could not dispatch a message to the daemon" (broken pipe on the loopback
socket), force IPv4 for both client and daemon:
`GRADLE_OPTS=-Djava.net.preferIPv4Stack=true` and the same flag inside
`-Dorg.gradle.jvmargs`. Never hand-repack a built APK (swap assets and
re-sign): such a package can verify locally yet fail to install on device;
always rebuild from source.

`run sync` sets `NODE_PATH` so the Capacitor CLI finds `@capacitor/android`
in `android-shell/node_modules` rather than a root `node_modules`.

Cleartext http is allowed (`usesCleartextTraffic` plus the generated network
security config) because private-network servers are plain http. That means
traffic to such a server is unencrypted; prefer a Connect https address
outside a trusted private network.

Icons and splash screens are generated from `public/favicon.png`.
