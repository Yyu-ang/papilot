# Papilot Android shell

A Capacitor shell that loads a remote Papilot server in a fullscreen Android
WebView. The Papilot frontend is **not** bundled into the APK: the only web
assets in the app are the launcher page in `www/`, where the user enters the
server address (for example `http://192.0.2.10:7275` on a private network;
remembered in `localStorage`, auto-connected on later launches).
No server is prefilled: the list starts empty and only holds addresses the
user added. The launcher follows the system language (Chinese or English),
and a server can be saved even when its health check fails (it may simply be
off, or unreachable from the current network). Everything after that is
served by the Papilot server itself, so server updates need no new APK.

Layout:

- `../android/` — the Capacitor Android project (`ai.papilot.app`, minSdk 26).
  `MainActivity` adds fullscreen, the back key (WebView history, then an
  exit / change-server dialog), downloads, the navigation policy and renderer
  recovery. File picking comes from Capacitor's `BridgeWebChromeClient`.
- `../android/app/src/main/java/ai/papilot/app/` — the shell's own code:
  - `ServerOrigins` — origin normalization, the server allowlist and the
    navigation policy, as pure logic so host unit tests can cover it.
  - `ShellBridge` — the one JS bridge (`PapilotShell`), and the native half
    of the server list.
  - `MainActivity` — lifecycle, navigation, downloads, renderer recovery.
- `../capacitor.config.json` — app id/name, `webDir`, and the Capacitor-side
  trust settings (`allowNavigation: ["localhost"]`: Capacitor itself only
  trusts the bundled launcher; the shell decides navigation).
- `www/index.html` — the launcher page.
- This folder's `package.json` — Capacitor dependencies, kept out of the root
  package so the server install stays unchanged. The generated
  `android/capacitor.settings.gradle` points into `android-shell/node_modules`,
  so install here before building. The Capacitor CLI requires Node 24.

## What the shell trusts, and why

The WebView shows pages from the user's server, so the app has to decide what
a page may ask of it. Three rules, all enforced on the native side:

- **The JS bridge is a `WebMessageListener`.** `addJavascriptInterface`
  exposes its methods to *every* frame and only ever reports the top-level
  URL, so it cannot tell who called. A `WebMessageListener` message carries
  the caller's origin and whether it came from the main frame; `ShellBridge`
  accepts a call only from the main frame of an origin the launcher
  registered (the launcher may change the list, nothing else may).
- **The server list is pushed as a whole.** The launcher sends its complete
  list on every render, so deleting, editing or resetting a server also drops
  that server's native authorization instead of leaving it registered.
- **Navigation stays inside the app for two kinds of page**: the bundled
  launcher, and the servers the user saved. Any other address - another host,
  another port, another scheme - is handed to the system browser. The
  launcher is trusted code bundled with the app, so a navigation it starts may
  reach an address whose registration is still in flight; nothing else gets
  that exemption.

The download bridge takes a file in bounded chunks on a background executor,
writes to a temp file, caps the size (64 MiB) and deletes the temp file on any
failure, so a big download never blocks the UI or fills the disk.

## Plain http on a private network

A self-hosted server on the LAN is usually plain `http`, and a WebView cannot
reach it unless cleartext is allowed. Android's network security config
cannot allow cleartext for "any address in a private range" - it only takes
host names - so cleartext stays enabled for the app (`server.cleartext` and
`network_security_config.xml`). That is the trade-off: **traffic to a LAN
address is unencrypted**, and anyone on that network could read it. Use a
Connect `https` address anywhere outside a network you control. Mixed content
is off, so an `https` page never loads `http` subresources.

## Build in CI / distribution

`.github/workflows/android.yml` runs on pull requests that touch `android/`,
`android-shell/`, `capacitor.config.json` or the workflow itself, and on
demand (Actions → Android → Run workflow). It installs the shell
dependencies, syncs Capacitor, runs `testDebugUnitTest`, assembles the debug
APK and uploads it as `papilot-android-apk-debug`. Nothing is published.

The debug APK is signed with the runner's debug key, which changes per runner,
so Android refuses to install it over a differently signed version: it is for
smoke tests only. A distributable APK comes from the release build type, which
is only signed when the repository secrets `PAPILOT_KEYSTORE_BASE64` (the
fixed keystore, base64-encoded), `PAPILOT_KEYSTORE_PASSWORD` and optionally
`PAPILOT_KEY_ALIAS` are set; the workflow then builds and uploads
`papilot-android-apk-release`. Without those secrets the release steps are
skipped and the run says so - no APK is built with a different signature and
presented as a release. Download the artifact from the workflow run and share
the APK file directly (sideload); there is no store listing.

The app version lives in two places that must stay in sync:
`android-shell/package.json` (`version`) and `android/app/build.gradle`
(`versionName`, with `versionCode` bumped for every distributed build).

There is no emulator job. Booting an emulator on a hosted runner is slow and
unreliable, and the checks that need one (health probe against a real server,
reading a PDF, file downloads) need a reachable Papilot server. The origin and
navigation rules those depend on are covered by `testDebugUnitTest`.

## Build locally (debug APK)

Requires JDK 21, Node 24 and the Android SDK (platform 37.0, build-tools 37.0.0):

```sh
npm --prefix android-shell ci
npm --prefix android-shell run sync   # copies www/ + config into android/
cd android
./gradlew testDebugUnitTest assembleDebug
```

Distributed APKs must be signed with the fixed Papilot key, not the
machine-local debug key: a changed signature makes Android refuse to install
over the previous version. Point the release build at the keystore via
environment (the key and its password never live in the repo):

```sh
export PAPILOT_KEYSTORE=/path/to/papilot-signing.keystore
export PAPILOT_KEYSTORE_PASSWORD=...   # key password defaults to this
export PAPILOT_KEY_ALIAS=papilot       # optional, this is the default
cd android && ./gradlew --no-daemon assembleRelease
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

Icons and splash screens are generated from `public/favicon.png`.

## Never ship an APK without its launcher pages

The start page reaches the APK only through `cap sync`, into
`android/app/src/main/assets/public` (generated, ignored by git). An APK built
without it has nothing for Capacitor's local server to serve at
`https://localhost/`, and the phone shows "the page at https://localhost/ could
not be loaded (net::ERR_CONNECTION_REFUSED)" - which is what 0.3.0 did.

`scripts/build-android.mjs` is the supported way to build, and it cannot produce
that APK: it runs `cap sync` itself, refuses to continue when the synced
`index.html`/`icon.png` are missing or empty, and after the build reads the APK
back to confirm both entries are inside (deleting the APK when they are not).
The Android workflow runs the same checks.

```sh
node scripts/build-android.mjs                 # install, sync, test, signed-or-unsigned release APK
node scripts/build-android.mjs --debug         # same, with assembleDebug
node scripts/build-android.mjs --check-apk <apk>
```

## If a page cannot be loaded

A failure of the whole page (the main frame only - a missing image or script
never counts) no longer shows the WebView's raw error page. `MainActivity` puts
its own screen in front of it: the address that failed, a plain-language reason
(refused / timed out / name not found / server error), and three actions -
Retry (load that address again), Change server (back to the launcher page with
the saved list, history cleared) and Exit. A 4xx response stays the server's own
page, because that is a real answer (the LAN pairing page, a permission notice).
If the failure is the app's own start page, the screen says the installation is
incomplete and to reinstall.
