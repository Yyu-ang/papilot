package ai.papilot.app;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Log;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The one JS bridge the shell exposes, and the native half of the server list.
 *
 * <p>The bundled launcher page (https://localhost) may change the list of
 * authorized servers. A page served by one of those servers may hand a file to
 * the shell to download. Both rules are checked against the origin and frame the
 * WebView reports for the *caller*, which the old {@code addJavascriptInterface}
 * bridge could not do: it exposed its methods to every frame and only knew the
 * top-level URL.
 *
 * <p>Messages arrive on the UI thread. Only the allowlist update is answered
 * there (it must be current before the next navigation); everything that touches
 * bytes runs on {@link #downloads}, so a large file never blocks the UI.
 */
final class ShellBridge {

    /** Name the injected object uses: {@code PapilotShell.postMessage(...)}. */
    static final String JS_NAME = "PapilotShell";

    private static final String TAG = "PapilotShell";
    private static final String PREFS = "papilot_shell";
    private static final String PREF_SERVER_ORIGINS = "server_origins";
    private static final String TEMP_DIR = "shell-downloads";

    /** Refuse absurd downloads instead of filling the disk. */
    private static final long MAX_DOWNLOAD_BYTES = 64L * 1024 * 1024;
    /** Largest single base64 chunk accepted from the page. */
    private static final int MAX_CHUNK_CHARS = 2 * 1024 * 1024;

    private final Context context;
    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService downloads = Executors.newSingleThreadExecutor();
    private final Object lock = new Object();

    /** Servers the launcher authorized; guarded by {@link #lock}. */
    private Set<String> origins;
    /** Rules the listener is currently registered with; guarded by {@link #lock}. */
    private Set<String> rules;
    private boolean listenerInstalled;

    /** Download in flight. Only touched on the download executor. */
    private DownloadSession session;

    ShellBridge(WebView webView) {
        this.webView = webView;
        this.context = webView.getContext().getApplicationContext();
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        this.origins = new LinkedHashSet<>(prefs.getStringSet(PREF_SERVER_ORIGINS, new LinkedHashSet<String>()));
        this.rules = ServerOrigins.rulesOf(origins);
        discardTempFiles();
        installListener();
    }

    /** Origins the launcher authorized. Snapshot, safe to read from any thread. */
    Set<String> origins() {
        synchronized (lock) {
            return new LinkedHashSet<>(origins);
        }
    }

    /** Stops the download executor; the activity is going away. */
    void shutdown() {
        downloads.shutdownNow();
        closeSession(true);
    }

    // ---- the bridge ----

    private void installListener() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            // Without the feature the WebView cannot report where a message came
            // from, so there is no safe bridge. The shell keeps working, downloads
            // through the bridge do not.
            Log.w(TAG, "WebView cannot report a caller origin; shell bridge disabled.");
            return;
        }
        try {
            if (listenerInstalled) WebViewCompat.removeWebMessageListener(webView, JS_NAME);
            WebViewCompat.addWebMessageListener(webView, JS_NAME, currentRules(), listener);
            listenerInstalled = true;
        } catch (RuntimeException e) {
            // Failing closed is the only safe outcome: no object, no bridge.
            listenerInstalled = false;
            Log.w(TAG, "Could not install the shell bridge: " + e);
        }
    }

    private final WebViewCompat.WebMessageListener listener = new WebViewCompat.WebMessageListener() {
        @Override
        public void onPostMessage(WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy replyProxy) {
            handle(sourceOrigin, isMainFrame, message == null ? null : message.getData());
        }
    };

    private void handle(Uri sourceOrigin, boolean isMainFrame, String payload) {
        // An iframe or a popup of a remote page must never reach the bridge.
        if (!isMainFrame || sourceOrigin == null || payload == null) return;
        String origin = ServerOrigins.originOf(sourceOrigin.toString());
        if (origin == null) return;
        JSONObject message;
        try {
            message = new JSONObject(payload);
        } catch (Exception e) {
            return;
        }
        String op = message.optString("op", "");
        if (op.equals("setServers")) {
            // Only the bundled launcher decides which servers are authorized.
            if (ServerOrigins.LAUNCHER_ORIGIN.equals(origin)) setServers(message.optJSONArray("urls"));
            return;
        }
        if (!ServerOrigins.isRegisteredServer(origin, origins())) return;
        if (op.equals("downloadStart")) {
            startDownload(origin, message.optString("id", ""), message.optString("fileName", ""), message.optString("mimeType", ""));
        } else if (op.equals("downloadChunk")) {
            appendChunk(origin, message.optString("id", ""), message.optString("data", ""));
        } else if (op.equals("downloadFinish")) {
            finishDownload(origin, message.optString("id", ""));
        } else if (op.equals("downloadFailed")) {
            failDownload(origin, message.optString("id", ""), message.optString("message", ""));
        }
    }

    /**
     * Replaces the authorized set with the launcher's list, so deleting, editing
     * or resetting a server drops its authorization instead of leaving it behind.
     */
    private void setServers(JSONArray urls) {
        Set<String> next = new LinkedHashSet<>();
        if (urls != null) {
            for (int i = 0; i < urls.length(); i++) {
                String origin = ServerOrigins.originOf(urls.optString(i, ""));
                if (origin != null) next.add(origin);
            }
        }
        Set<String> nextRules = ServerOrigins.rulesOf(next);
        boolean changed;
        boolean rulesChanged;
        synchronized (lock) {
            changed = !next.equals(origins);
            rulesChanged = !nextRules.equals(rules);
            origins = next;
            rules = nextRules;
        }
        if (changed) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putStringSet(PREF_SERVER_ORIGINS, new LinkedHashSet<>(next))
                .apply();
        }
        // Only re-register when the rule set moved: the injected object carries
        // the allowlist, and re-adding it costs a WebView round trip.
        if (listenerInstalled && rulesChanged) installListener();
    }

    private Set<String> currentRules() {
        synchronized (lock) {
            return new LinkedHashSet<>(rules);
        }
    }

    // ---- downloads ----

    private void startDownload(final String origin, final String id, String fileName, String mimeType) {
        if (id.isEmpty()) return;
        final String name = sanitizeName(fileName);
        final String type = mimeType == null ? "" : mimeType;
        downloads.execute(() -> {
            closeSession(true);
            try {
                File file = new File(tempDir(), id + ".part");
                session = new DownloadSession(id, origin, name, type, file, new BufferedOutputStream(new FileOutputStream(file)));
            } catch (Exception e) {
                session = null;
                fail(I18n.tr("Download failed: ", "下载失败：") + e.getMessage());
            }
        });
    }

    private void appendChunk(final String origin, final String id, String data) {
        if (data.isEmpty()) return;
        if (data.length() > MAX_CHUNK_CHARS) {
            downloads.execute(() -> abort(I18n.tr("Download failed: file too large", "下载失败：文件过大")));
            return;
        }
        downloads.execute(() -> {
            DownloadSession current = session;
            if (current == null || !current.belongsTo(id, origin)) return;
            try {
                write(current, current.stream.offer(data));
            } catch (IllegalArgumentException e) {
                abort(I18n.tr("Download failed: corrupt data", "下载失败：数据损坏"));
            } catch (Exception e) {
                abort(I18n.tr("Download failed: ", "下载失败：") + e.getMessage());
            }
        });
    }

    private void finishDownload(final String origin, final String id) {
        downloads.execute(() -> {
            DownloadSession current = session;
            if (current == null || !current.belongsTo(id, origin)) return;
            session = null;
            try {
                write(current, current.stream.finish(null));
                current.out.close();
                if (current.bytes <= 0) throw new IllegalStateException("empty file");
                publish(current);
                current.file.delete();
                notify(I18n.tr("Downloaded ", "已下载 ") + current.fileName);
            } catch (Exception e) {
                current.file.delete();
                fail(I18n.tr("Download failed: ", "下载失败：") + e.getMessage());
            }
        });
    }

    private void failDownload(final String origin, final String id, String message) {
        downloads.execute(() -> {
            DownloadSession current = session;
            if (current == null || !current.belongsTo(id, origin)) return;
            abort(I18n.tr("Download failed: ", "下载失败：") + (message == null || message.isEmpty() ? "unknown error" : message));
        });
    }

    private void write(DownloadSession current, byte[] bytes) throws Exception {
        current.bytes += bytes.length;
        if (current.bytes > MAX_DOWNLOAD_BYTES) throw new IllegalStateException("file too large");
        current.out.write(bytes);
    }

    private void abort(String message) {
        closeSession(true);
        fail(message);
    }

    /** Closes and removes the running download; {@code remove} deletes its bytes. */
    private void closeSession(boolean remove) {
        DownloadSession current = session;
        session = null;
        if (current == null) return;
        try {
            current.out.close();
        } catch (Exception ignored) {
            // Nothing useful left to do with a broken stream.
        }
        if (remove) current.file.delete();
    }

    /** Hands the finished bytes to Android's download storage, off the UI thread. */
    private void publish(DownloadSession current) throws Exception {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, current.fileName);
            if (!current.mimeType.isEmpty()) values.put(MediaStore.Downloads.MIME_TYPE, current.mimeType);
            Uri uri = context.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IllegalStateException("could not create the download");
            try (OutputStream out = context.getContentResolver().openOutputStream(uri)) {
                if (out == null) throw new IllegalStateException("could not open the download");
                copy(current.file, out);
            }
            return;
        }
        File dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) throw new IllegalStateException("no download directory");
        try (OutputStream out = new FileOutputStream(new File(dir, current.fileName))) {
            copy(current.file, out);
        }
    }

    private static void copy(File source, OutputStream out) throws Exception {
        try (java.io.InputStream in = new java.io.FileInputStream(source)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
        }
    }

    private File tempDir() {
        File dir = new File(context.getCacheDir(), TEMP_DIR);
        if (!dir.exists() && !dir.mkdirs()) Log.w(TAG, "Could not create the download directory");
        return dir;
    }

    /** A killed process can leave a partial download behind; none of it is needed. */
    private void discardTempFiles() {
        File[] files = tempDir().listFiles();
        if (files == null) return;
        for (File file : files) {
            if (file.isFile() && !file.delete()) Log.w(TAG, "Could not remove " + file.getName());
        }
    }

    private static String sanitizeName(String fileName) {
        String name = fileName == null || fileName.isEmpty() ? "papilot-download" : fileName;
        return new File(name).getName();
    }

    private void notify(String text) {
        main.post(() -> Toast.makeText(context, text, Toast.LENGTH_SHORT).show());
    }

    private void fail(String text) {
        main.post(() -> Toast.makeText(context, text, Toast.LENGTH_LONG).show());
    }

    /** One in-flight download: a temp file plus the base64 tail that did not fill a quad. */
    private static final class DownloadSession {
        final String id;
        final String origin;
        final String fileName;
        final String mimeType;
        final File file;
        final OutputStream out;
        final Base64Stream stream = new Base64Stream();
        long bytes;

        DownloadSession(String id, String origin, String fileName, String mimeType, File file, OutputStream out) {
            this.id = id;
            this.origin = origin;
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.file = file;
            this.out = out;
        }

        /** A chunk may only extend the download the same origin started. */
        boolean belongsTo(String otherId, String otherOrigin) {
            return id.equals(otherId) && origin.equals(otherOrigin);
        }
    }
}
