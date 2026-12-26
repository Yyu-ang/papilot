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
import android.view.ViewGroup;
import android.view.ViewParent;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Thin shell around a remote Papilot server.
 *
 * The bundled web assets are only the launcher page (android-shell/www) where
 * the user enters the server address; the Papilot frontend itself is served
 * by that server and loaded into the WebView. File picking is handled by
 * Capacitor's BridgeWebChromeClient; this activity adds fullscreen, the
 * Android back key, downloads, and the PapilotShell WebMessage bridge.
 */
public class MainActivity extends BridgeActivity {

    /** Local launcher origin served by Capacitor (see capacitor.config.json). */
    private static final String LAUNCHER_URL = "https://localhost/";
    private static final String BRIDGE_NAME = "PapilotShell";

    private static final String PREFS = "papilot_shell";
    private static final String PREF_SERVER_ORIGINS = "server_origins";
    /** Upper bound for a blob download received through the bridge. */
    private static final int MAX_BASE64_LENGTH = 96 * 1024 * 1024;
    private static final long MAX_DOWNLOAD_BYTES = 72L * 1024 * 1024;

    private static volatile String pendingRestoreUrl;
    private static final ExecutorService originWrites = Executors.newSingleThreadExecutor();
    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();
    private String lastPageUrl = LAUNCHER_URL;
    private boolean recoveringRenderer;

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
        webView.getSettings().setAllowFileAccess(false);
        webView.getSettings().setAllowContentAccess(false);
        webView.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        webView.clearCache(true);
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String target = request.getUrl().toString();
                if (ServerOrigins.isLauncher(target)) return super.shouldOverrideUrlLoading(view, request);
                if (ServerOrigins.isRegisteredServer(target, registeredOrigins())) return false;
                // Hand only deliberate external web links to the system browser.
                if (request.isForMainFrame() && request.hasGesture() && !request.isRedirect()
                        && ServerOrigins.originOf(target) != null) {
                    return super.shouldOverrideUrlLoading(view, request);
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                // Form POSTs skip shouldOverrideUrlLoading. Cleartext resources also require a saved origin.
                String target = request.getUrl().toString();
                if ((request.isForMainFrame() || "http".equals(request.getUrl().getScheme()))
                        && !ServerOrigins.isLauncher(target)
                        && !ServerOrigins.isRegisteredServer(target, registeredOrigins())) {
                    return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null, null);
                }
                return super.shouldInterceptRequest(view, request);
            }
        });
        // A killed renderer (memory pressure while a PDF renders) otherwise
        // leaves a permanent white screen. Keep the last URL before the crash,
        // remove the dead WebView, and recreate the activity with a new one.
        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public void onPageStarted(WebView view) {
                recordPageUrl(view);
            }

            @Override
            public void onPageLoaded(WebView view) {
                recordPageUrl(view);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                return handleRenderProcessGone(view);
            }
        });

        String restoreUrl = pendingRestoreUrl;
        pendingRestoreUrl = null;
        if (restoreUrl != null) {
            String target = ShellRecovery.recoveryUrl(restoreUrl, registeredOrigins(), LAUNCHER_URL);
            lastPageUrl = target;
            webView.loadUrl(target);
        }

        installBridge(webView);
        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (!ServerOrigins.isRegisteredServer(webView.getUrl(), registeredOrigins())) {
                Toast.makeText(this, tr("Download blocked: unrecognized server", "已拦截下载：不是已保存的服务器"), Toast.LENGTH_LONG).show();
                return;
            }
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
                    WebView current = getBridge() != null ? getBridge().getWebView() : null;
                    if (current != null && current.canGoBack()) {
                        current.goBack();
                        return;
                    }
                    new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Papilot")
                        .setMessage(tr("Leave Papilot, or connect to a different server?", "退出 Papilot，还是换一台服务器连接？"))
                        .setPositiveButton(tr("Exit", "退出"), (dialog, which) -> finish())
                        .setNeutralButton(tr("Change server", "换服务器"), (dialog, which) -> {
                            if (current != null) current.loadUrl(LAUNCHER_URL);
                        })
                        .setNegativeButton(tr("Cancel", "取消"), null)
                        .show();
                }
            }
        );
    }

    private void recordPageUrl(WebView view) {
        if (view == null) return;
        String current = view.getUrl();
        if (current != null && !current.isEmpty()) lastPageUrl = current;
    }

    private boolean handleRenderProcessGone(WebView view) {
        if (recoveringRenderer) return true;
        recoveringRenderer = true;
        String restoreUrl = ShellRecovery.recoveryUrl(lastPageUrl, registeredOrigins(), LAUNCHER_URL);
        pendingRestoreUrl = restoreUrl;
        // The crashed WebView must be detached and destroyed before a new
        // activity/WebView is created; touching the dead instance is unsafe.
        ViewParent parent = view.getParent();
        if (parent instanceof ViewGroup) {
            ((ViewGroup) parent).removeView(view);
        }
        try {
            view.destroy();
        } catch (Exception ignored) {
            // Already unusable after renderer loss.
        }
        recreate();
        return true;
    }

    private void installBridge(WebView webView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            return;
        }
        WebViewCompat.addWebMessageListener(
            webView,
            BRIDGE_NAME,
            Collections.singleton("*"),
            new WebViewCompat.WebMessageListener() {
                @Override
                public void onPostMessage(
                    WebView view,
                    WebMessageCompat message,
                    Uri sourceOrigin,
                    boolean isMainFrame,
                    JavaScriptReplyProxy replyProxy
                ) {
                    handleBridgeMessage(message, sourceOrigin, isMainFrame, replyProxy);
                }
            }
        );
    }

    private void handleBridgeMessage(WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame,
                                     JavaScriptReplyProxy replyProxy) {
        if (message == null || message.getData() == null) return;
        String origin = sourceOrigin != null ? sourceOrigin.toString() : null;
        JSONObject payload;
        try {
            payload = new JSONObject(message.getData());
        } catch (Exception e) {
            return;
        }
        String type = payload.optString("type", "");
        if ("syncServers".equals(type)) {
            if (!ServerOrigins.mayRegisterServers(origin, isMainFrame)) return;
            JSONArray urls = payload.optJSONArray("urls");
            List<String> list = new ArrayList<>();
            if (urls != null) {
                for (int i = 0; i < urls.length(); i++) list.add(urls.optString(i, ""));
            }
            Set<String> origins = ServerOrigins.originsOf(list);
            String approved = ServerOrigins.originOf(payload.optString("approved", ""));
            String requestId = payload.optString("requestId", "");
            String target = payload.optString("target", "");
            // Serialize saves and revocations, including across activity recreation.
            originWrites.execute(() -> {
                // A stale WebView snapshot after process death must never grant a revoked origin again.
                Set<String> allowed = registeredOrigins();
                if (approved != null) allowed.add(approved);
                origins.retainAll(allowed);
                SharedPreferences.Editor editor = getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit();
                if (origins.isEmpty()) editor.remove(PREF_SERVER_ORIGINS);
                else editor.putStringSet(PREF_SERVER_ORIGINS, origins);
                boolean saved = editor.commit();
                if (requestId.isEmpty() || !saved) return;
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (target.isEmpty()) {
                        replyProxy.postMessage(new JSONArray().put(requestId).put(new JSONArray(origins)).toString());
                    } else if (ServerOrigins.isRegisteredServer(target, origins)
                            && ServerOrigins.isRegisteredServer(target, registeredOrigins())) {
                        replyProxy.postMessage(requestId);
                    }
                });
            });
            return;
        }
        if ("saveBase64File".equals(type)) {
            if (!ServerOrigins.mayUseDownloadBridge(origin, isMainFrame, registeredOrigins())) {
                toast(tr("Download blocked: unrecognized server", "已拦截下载：不是已保存的服务器"));
                return;
            }
            String fileName = payload.optString("fileName", "");
            String mimeType = payload.optString("mimeType", "");
            String base64 = payload.optString("base64", "");
            if (base64.length() > MAX_BASE64_LENGTH) {
                toast(tr("Download failed: file too large", "下载失败：文件过大"));
                return;
            }
            try {
                downloadExecutor.execute(() -> saveBase64File(fileName, mimeType, base64));
            } catch (RejectedExecutionException e) {
                toast(tr("Download failed: ", "下载失败：") + e.getMessage());
            }
            return;
        }
        if ("downloadFailed".equals(type)) {
            if (!ServerOrigins.mayUseDownloadBridge(origin, isMainFrame, registeredOrigins())) return;
            toast(tr("Download failed: ", "下载失败：") + payload.optString("message", ""));
        }
    }

    private void saveBase64File(String fileName, String mimeType, String base64) {
        String safeName = new File(fileName == null || fileName.isEmpty() ? "papilot-download" : fileName).getName();
        Uri uri = null;
        File legacyFile = null;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                if (mimeType != null && !mimeType.isEmpty()) {
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                }
                uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IllegalStateException("Could not create download");
                try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                    if (out == null) throw new IllegalStateException("Could not open download");
                    Base64StreamDecoder.decode(base64, MAX_DOWNLOAD_BYTES, out);
                }
            } else {
                File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) throw new IllegalStateException("No download directory");
                legacyFile = new File(dir, safeName);
                try (FileOutputStream out = new FileOutputStream(legacyFile)) {
                    Base64StreamDecoder.decode(base64, MAX_DOWNLOAD_BYTES, out);
                }
            }
            toast(tr("Downloaded ", "已下载 ") + safeName);
        } catch (Exception e) {
            if (uri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try {
                    getContentResolver().delete(uri, null, null);
                } catch (Exception ignored) {
                    // Best-effort cleanup of the partial entry.
                }
            }
            if (legacyFile != null && legacyFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                legacyFile.delete();
            }
            toast(tr("Download failed: ", "下载失败：") + (e.getMessage() == null ? "error" : e.getMessage()));
        }
    }

    private void toast(String text) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            Toast.makeText(MainActivity.this, text, Toast.LENGTH_LONG).show();
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemBars();
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        // Persist WebView's existing cookies off the UI thread before Android reclaims the process.
        originWrites.execute(CookieManager.getInstance()::flush);
    }

    @Override
    public void onDestroy() {
        downloadExecutor.shutdownNow();
        super.onDestroy();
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
            "(function(){" +
            "function send(msg){if(window.PapilotShell&&typeof PapilotShell.postMessage==='function'){PapilotShell.postMessage(JSON.stringify(msg));}}" +
            "fetch(" + JSONObject.quote(url) + ").then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.blob();}).then(function(b){" +
            "if(b.size>" + MAX_DOWNLOAD_BYTES + "){throw new Error('file too large');}" +
            "var reader=new FileReader();" +
            "reader.onloadend=function(){var s=String(reader.result||'');var i=s.indexOf(',');" +
            "send({type:'saveBase64File',fileName:" + JSONObject.quote(fileName) + ",mimeType:" + JSONObject.quote(mimeType == null ? "" : mimeType) + ",base64:i>=0?s.slice(i+1):''});};" +
            "reader.onerror=function(){send({type:'downloadFailed',message:'Could not read file'});};" +
            "reader.readAsDataURL(b);" +
            "}).catch(function(e){send({type:'downloadFailed',message:String(e&&e.message||e)});});" +
            "})();";
        webView.evaluateJavascript(script, null);
    }
}