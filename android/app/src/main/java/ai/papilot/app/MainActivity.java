package ai.papilot.app;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Thin shell around a remote Papilot server.
 *
 * The bundled web assets are only the launcher page (android-shell/www) where
 * the user enters the server address; the Papilot frontend itself is served
 * by that server and loaded into the WebView. File picking is handled by
 * Capacitor's BridgeWebChromeClient; this activity adds fullscreen, the
 * Android back key, and downloads, which Capacitor does not provide.
 */
public class MainActivity extends BridgeActivity {

    /** Local launcher origin served by Capacitor (see capacitor.config.json). */
    private static final String LAUNCHER_URL = "https://localhost/";

    private static final String PREFS = "papilot_shell";
    private static final String PREF_SERVER_ORIGINS = "server_origins";
    /** Refuse absurd bridge payloads instead of decoding them into memory. */
    private static final int MAX_BASE64_LENGTH = 96 * 1024 * 1024;

    private static boolean zh() {
        return Locale.getDefault().getLanguage().startsWith("zh");
    }

    private static String tr(String en, String zhText) {
        return zh() ? zhText : en;
    }

    private Set<String> registeredOrigins() {
        SharedPreferences prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return new HashSet<>(prefs.getStringSet(PREF_SERVER_ORIGINS, new HashSet<>()));
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        hideSystemBars();

        WebView webView = getBridge().getWebView();
        // The frontend is served by the user's server and updates there; a
        // cached shell would pin the phone to an older build. Never serve
        // the shell from cache, and drop whatever an older version stored.
        webView.getSettings().setCacheMode(WebSettings.LOAD_NO_CACHE);
        webView.clearCache(true);
        // A killed renderer (memory pressure while a PDF renders) otherwise
        // leaves a permanent white screen; reload the page it was showing.
        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                String url = view.getUrl();
                view.loadUrl(url != null ? url : LAUNCHER_URL);
                return true;
            }
        });
        webView.addJavascriptInterface(new BlobDownloadBridge(), "PapilotShell");
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                downloadWithManager(url, userAgent, contentDisposition, mimeType);
            } else if (url != null && url.startsWith("blob:")) {
                downloadBlob(webView, url, contentDisposition, mimeType);
            } else {
                Toast.makeText(this, tr("This download is not supported in the app", "应用内不支持这种下载"), Toast.LENGTH_LONG).show();
            }
        });

        getOnBackPressedDispatcher().addCallback(
            this,
            new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (webView.canGoBack()) {
                        webView.goBack();
                        return;
                    }
                    new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Papilot")
                        .setMessage(tr("Leave Papilot, or connect to a different server?", "退出 Papilot，还是换一台服务器连接？"))
                        .setPositiveButton(tr("Exit", "退出"), (dialog, which) -> finish())
                        .setNeutralButton(tr("Change server", "换服务器"), (dialog, which) -> webView.loadUrl(LAUNCHER_URL))
                        .setNegativeButton(tr("Cancel", "取消"), null)
                        .show();
                }
            }
        );
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemBars();
        }
    }

    private void hideSystemBars() {
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }

    private void downloadWithManager(String url, String userAgent, String contentDisposition, String mimeType) {
        String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
        DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
        request.setTitle(fileName);
        request.setMimeType(mimeType);
        request.addRequestHeader("User-Agent", userAgent);
        String cookies = CookieManager.getInstance().getCookie(url);
        if (cookies != null) {
            request.addRequestHeader("Cookie", cookies);
        }
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
        DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
        manager.enqueue(request);
        Toast.makeText(this, tr("Downloading ", "正在下载 ") + fileName, Toast.LENGTH_SHORT).show();
    }

    /** blob: URLs only exist inside the page, so read the blob there and hand the bytes back. */
    private void downloadBlob(WebView webView, String url, String contentDisposition, String mimeType) {
        String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
        String script =
            "fetch(" +
            org.json.JSONObject.quote(url) +
            ").then(function(r){return r.blob();}).then(function(b){" +
            "var reader=new FileReader();" +
            "reader.onloadend=function(){PapilotShell.saveBase64File(" +
            org.json.JSONObject.quote(fileName) +
            "," +
            org.json.JSONObject.quote(mimeType == null ? "" : mimeType) +
            ",String(reader.result).split(',')[1]||'');};" +
            "reader.readAsDataURL(b);" +
            "}).catch(function(e){PapilotShell.downloadFailed(String(e));});";
        webView.evaluateJavascript(script, null);
    }

    public class BlobDownloadBridge {

        /**
         * Called by the launcher page for each server the user saved there.
         * Registration is accepted only while the launcher itself is showing,
         * so a remote page cannot register its own origin and then use the
         * download bridge.
         */
        @JavascriptInterface
        public void registerServer(String url) {
            String origin = ServerOrigins.originOf(url);
            if (origin == null) return;
            runOnUiThread(() -> {
                WebView webView = getBridge().getWebView();
                if (!ServerOrigins.isLauncher(webView.getUrl())) return;
                Set<String> origins = registeredOrigins();
                if (origins.add(origin)) {
                    getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                        .edit()
                        .putStringSet(PREF_SERVER_ORIGINS, origins)
                        .apply();
                }
            });
        }

        @JavascriptInterface
        public void saveBase64File(String fileName, String mimeType, String base64) {
            runOnUiThread(() -> {
                WebView webView = getBridge().getWebView();
                if (!ServerOrigins.isRegisteredServer(webView.getUrl(), registeredOrigins())) {
                    Toast.makeText(
                        MainActivity.this,
                        tr("Download blocked: unrecognized server", "已拦截下载：不是已保存的服务器"),
                        Toast.LENGTH_LONG
                    ).show();
                    return;
                }
                if (base64 == null || base64.length() > MAX_BASE64_LENGTH) {
                    Toast.makeText(
                        MainActivity.this,
                        tr("Download failed: file too large", "下载失败：文件过大"),
                        Toast.LENGTH_LONG
                    ).show();
                    return;
                }
                try {
                    byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                    String safeName = new File(fileName == null || fileName.isEmpty() ? "papilot-download" : fileName).getName();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                        if (mimeType != null && !mimeType.isEmpty()) {
                            values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                        }
                        Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        if (uri == null) throw new IllegalStateException("Could not create download");
                        try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                            if (out == null) throw new IllegalStateException("Could not open download");
                            out.write(bytes);
                        }
                    } else {
                        File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                        if (dir == null) throw new IllegalStateException("No download directory");
                        try (FileOutputStream out = new FileOutputStream(new File(dir, safeName))) {
                            out.write(bytes);
                        }
                    }
                    Toast.makeText(MainActivity.this, tr("Downloaded ", "已下载 ") + safeName, Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    Toast.makeText(
                        MainActivity.this,
                        tr("Download failed: ", "下载失败：") + e.getMessage(),
                        Toast.LENGTH_LONG
                    ).show();
                }
            });
        }

        @JavascriptInterface
        public void downloadFailed(String message) {
            runOnUiThread(() -> {
                WebView webView = getBridge().getWebView();
                if (!ServerOrigins.isRegisteredServer(webView.getUrl(), registeredOrigins())) return;
                Toast.makeText(
                    MainActivity.this,
                    tr("Download failed: ", "下载失败：") + message,
                    Toast.LENGTH_LONG
                ).show();
            });
        }
    }
}
