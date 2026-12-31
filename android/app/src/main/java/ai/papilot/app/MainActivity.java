package ai.papilot.app;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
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
    /** Background of the app error screen, matching the app's own window colour. */
    private static final int ERROR_BACKGROUND = 0xFF111318;

    /** The app error screen, built on first use and kept for the activity's life. */
    private View loadErrorPanel;
    private TextView loadErrorAddress;
    private TextView loadErrorReason;
    private String loadErrorUrl;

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
        // Replacing Capacitor's client keeps its local-server and lifecycle
        // plumbing while adding the app error screen on top.
        webView.setWebViewClient(new ShellWebViewClient());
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

    /**
     * Watches the main frame so a failed load becomes the app's own error screen.
     *
     * <p>Without this the WebView draws its raw net::ERR_* page ("the page at
     * https://localhost/ could not be loaded"), which names no Papilot step, gives
     * no way to change the address and looks like the app is broken.
     */
    private final class ShellWebViewClient extends BridgeWebViewClient {

        ShellWebViewClient() {
            super(getBridge());
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            // A retry or a new address is loading again: take the error screen away.
            hideLoadError();
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            // A missing image, font or script is not an app failure.
            if (!LoadFailure.isWholePageFailure(request.isForMainFrame())) return;
            showLoadError(request.getUrl().toString(), LoadFailure.reasonOf(error == null ? 0 : error.getErrorCode(), ""));
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
            super.onReceivedHttpError(view, request, errorResponse);
            int status = errorResponse == null ? 0 : errorResponse.getStatusCode();
            // A 4xx is the server's own page (pairing, permission) and stays; only
            // a broken server (5xx) is replaced by the app screen.
            if (!LoadFailure.replacesHttpError(request.isForMainFrame(), status)) return;
            showLoadError(request.getUrl().toString(), LoadFailure.Reason.SERVER_ERROR);
        }
    }

    /** Puts the error screen in front of the page that could not be loaded. */
    private void showLoadError(String url, LoadFailure.Reason reason) {
        if (loadErrorPanel == null) loadErrorPanel = buildLoadErrorPanel();
        loadErrorUrl = url != null ? url : LAUNCHER_URL;
        loadErrorAddress.setText(loadErrorUrl);
        loadErrorReason.setText(reasonText(reason, loadErrorUrl));
        ViewGroup root = findViewById(android.R.id.content);
        if (loadErrorPanel.getParent() == null && root != null) {
            root.addView(loadErrorPanel, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }
        loadErrorPanel.setVisibility(View.VISIBLE);
        hideSystemBars();
    }

    private void hideLoadError() {
        if (loadErrorPanel != null) loadErrorPanel.setVisibility(View.GONE);
    }

    /** Plain-language explanation of what failed and what to try next. */
    private String reasonText(LoadFailure.Reason reason, String url) {
        boolean launcher = ServerOrigins.isLauncher(url);
        if (launcher) {
            // The bundled launcher page itself did not load: that is the app's
            // own content, so the address is not the user's problem.
            return tr(
                "Papilot's own start page did not load, so the app cannot open. This usually means the installation is incomplete (a build without its bundled pages). Reinstall the app; if it keeps happening, report it with the app version.",
                "Papilot 自带的启动页没有加载成功，所以应用无法打开。这通常说明安装包不完整（打包时缺少内置页面）。请重新安装应用；如果仍然出现，请连同应用版本一起反馈。"
            );
        }
        String causes;
        switch (reason) {
            case REFUSED:
                causes = tr("Nothing is listening at that address: the server is not running, or the address or port is wrong.",
                    "这个地址上没有服务在监听：服务器没开，或者地址、端口不对。");
                break;
            case TIMEOUT:
                causes = tr("The server did not answer in time. This phone may not be on the same network as the computer.",
                    "服务器没有及时响应。这台手机可能和电脑不在同一个网络里。");
                break;
            case NO_HOST:
                causes = tr("That address could not be found. Check the name or IP address.",
                    "找不到这个地址。请核对域名或 IP 地址。");
                break;
            case SERVER_ERROR:
                causes = tr("The server answered with an error (HTTP 5xx). Check the terminal where Papilot runs.",
                    "服务器返回了错误（HTTP 5xx）。请检查运行 Papilot 的终端。");
                break;
            default:
                causes = tr("The server could not be reached. Check that the computer is on, Papilot is running, and this phone is on the same network for a LAN address.",
                    "连不上服务器。请检查电脑是否开机、Papilot 是否在运行；局域网地址还要确认手机和电脑在同一个网络。");
                break;
        }
        return causes + " " + tr("Tap Retry to try again, or Change server to use another address.",
            "点「重试」再试一次，或点「换服务器」填写另一个地址。");
    }

    private View buildLoadErrorPanel() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(ERROR_BACKGROUND);
        scroll.setFillViewport(true);

        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(24);
        column.setPadding(padding, dp(48), padding, padding);

        TextView title = new TextView(this);
        title.setText(tr("Cannot open the server", "无法打开服务器"));
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 21);
        title.setPadding(0, 0, 0, dp(12));
        column.addView(title);

        loadErrorAddress = new TextView(this);
        loadErrorAddress.setTextColor(0xFF8FB8E0);
        loadErrorAddress.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        loadErrorAddress.setPadding(0, 0, 0, dp(20));
        column.addView(loadErrorAddress);

        loadErrorReason = new TextView(this);
        loadErrorReason.setTextColor(0xFFF0F0F0);
        loadErrorReason.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        loadErrorReason.setLineSpacing(0, 1.35f);
        loadErrorReason.setPadding(0, 0, 0, dp(28));
        column.addView(loadErrorReason);

        Button retry = new Button(this);
        retry.setText(tr("Retry", "重试"));
        retry.setOnClickListener(view -> {
            String url = loadErrorUrl != null ? loadErrorUrl : LAUNCHER_URL;
            hideLoadError();
            getBridge().getWebView().loadUrl(url);
        });
        column.addView(retry);

        Button change = new Button(this);
        change.setText(tr("Change server", "换服务器"));
        change.setOnClickListener(view -> {
            hideLoadError();
            // Back to the launcher page: the saved list is there to edit, and the
            // failed page is dropped from history so Back does not return to it.
            getBridge().getWebView().clearHistory();
            getBridge().getWebView().loadUrl(LAUNCHER_URL);
        });
        column.addView(change);

        Button exit = new Button(this);
        exit.setText(tr("Exit", "退出"));
        exit.setOnClickListener(view -> finish());
        column.addView(exit);

        scroll.addView(column, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        scroll.setVisibility(View.GONE);
        return scroll;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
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
