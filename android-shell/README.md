# Papilot Android shell

A Capacitor shell that loads a remote Papilot server in a fullscreen Android
WebView. The Papilot frontend is **not** bundled into the APK: the only web
assets in the app are the launcher page in `www/`, where the user enters the
server address (prefilled with `http://192.168.1.20:7275`, remembered in
`localStorage`, auto-connected on later launches). Everything after that is
served by the Papilot server itself, so server updates need no new APK.

Layout:

- `../android/` — the Capacitor Android project (`ai.papilot.app`, minSdk 26).
  `MainActivity` adds fullscreen, the back key (WebView history, then an
  exit / change-server dialog), and downloads (http/https via
  `DownloadManager`, `blob:` via a small JS bridge). File picking comes from
  Capacitor's `BridgeWebChromeClient`.
- `../capacitor.config.json` — app id/name, `webDir`, cleartext and
  `allowNavigation: ["*"]` so the WebView may navigate to the user's server
  (private-network http or a Connect https address) instead of handing the
  URL to an external browser.
- `www/index.html` — the launcher page.
- This folder's `package.json` — Capacitor dependencies, kept out of the root
  package so the server install stays unchanged. The generated
  `android/capacitor.settings.gradle` points into `android-shell/node_modules`,
  so install here before building.

## Build (debug APK)

Requires JDK 21 and the Android SDK (platform 37.0, build-tools 37.0.0):

```sh
npm --prefix android-shell ci
npm --prefix android-shell run sync   # copies www/ + config into android/
cd android
./gradlew assembleDebug               # app/build/outputs/apk/debug/app-debug.apk
```

`run sync` sets `NODE_PATH` so the Capacitor CLI finds `@capacitor/android`
in `android-shell/node_modules` rather than a root `node_modules`.

Cleartext http is allowed (`usesCleartextTraffic` plus the generated network
security config) because private-network servers are plain http. That means
traffic to such a server is unencrypted; prefer a Connect https address
outside a trusted private network.

Icons and splash screens are generated from `public/favicon.png`.
