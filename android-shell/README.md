# Papilot Android shell

A Capacitor shell that loads a remote Papilot server in a fullscreen Android
WebView. The Papilot frontend is **not** bundled into the APK: the only web
assets in the app are the launcher page in `www/`, where the user enters the
server address (for example `http://192.168.1.20:7275` on a private
network; remembered in `localStorage`, auto-connected on later launches).
No server is prefilled: the list starts empty and only holds addresses the
user added. The launcher follows the system language (Chinese or English),
and a server can be saved even when its health check fails (it may simply
be off, or unreachable from the current network). Everything after that is
served by the Papilot server itself, so server updates need no new APK.

Layout:

- `../android/` — the Capacitor Android project (`ai.papilot.app`, minSdk 26).
  `MainActivity` adds fullscreen, the back key (WebView history, then an
  exit / change-server dialog), and downloads (http/https via
  `DownloadManager`, `blob:` via a small JS bridge). The bridge only honours
  calls while the WebView shows a server the user saved in the launcher
  (the launcher registers those origins; remote pages cannot register
  themselves), so other pages the WebView may navigate to cannot write
  files through it. File picking comes from Capacitor's
  `BridgeWebChromeClient`.
- `../capacitor.config.json` — app id/name, `webDir`, cleartext and
  `allowNavigation: ["*"]` so the WebView may navigate to the user's server
  (private-network http or a Connect https address) instead of handing the
  URL to an external browser.
- `www/index.html` — the launcher page.
- This folder's `package.json` — Capacitor dependencies, kept out of the root
  package so the server install stays unchanged. The generated
  `android/capacitor.settings.gradle` points into `android-shell/node_modules`,
  so install here before building.

## Build in CI / distribution

`.github/workflows/android.yml` (Actions → Android → Run workflow) builds
the APK on a GitHub runner and uploads it as the `papilot-android-apk`
workflow artifact; it does not publish a release. For a distributable APK,
set the repository secrets `PAPILOT_KEYSTORE_BASE64` (the fixed keystore,
base64-encoded), `PAPILOT_KEYSTORE_PASSWORD`, and optionally
`PAPILOT_KEY_ALIAS`; the workflow then signs with that key. Without the
secrets it falls back to the runner's debug key — usable as a smoke test,
but its signature changes per runner, so never distribute that build:
Android refuses to install it over a previous version. Download the
artifact from the workflow run and share the APK file directly (sideload);
there is no store listing.

The app version lives in two places that must stay in sync:
`android-shell/package.json` (`version`) and `android/app/build.gradle`
(`versionName`, with `versionCode` bumped for every distributed build).

## Build locally (debug APK)

Requires JDK 21 and the Android SDK (platform 37.0, build-tools 37.0.0):

```sh
npm --prefix android-shell ci
npm --prefix android-shell run sync   # copies www/ + config into android/
cd android
./gradlew assembleDebug               # app/build/outputs/apk/debug/app-debug.apk
```

Distributed APKs must be signed with the fixed Papilot key, not the
machine-local debug key: a changed signature makes Android refuse to install
over the previous version. Point the build at the keystore via environment
(the key and its password never live in the repo):

```sh
export PAPILOT_KEYSTORE=/path/to/papilot-signing.keystore
export PAPILOT_KEYSTORE_PASSWORD=...   # key password defaults to this
export PAPILOT_KEY_ALIAS=papilot       # optional, this is the default
./gradlew --no-daemon assembleDebug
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
