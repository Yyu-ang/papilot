package ai.papilot.app;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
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
import org.json.JSONObject;

/**
 * Thin shell around a remote Papilot server.
 *
 * The bundled web assets are only the launcher page (android-shell/www) where
 * the user enters the server address; the Papilot frontend itself is served
 * by that server and loaded into the WebView. File picking is handled by
 * Capacitor's BridgeWebChromeClient; this activity adds fullscreen, the
 * Android back key, downloads, the navigation policy and renderer recovery,
 * which Capacitor does not provide.
 *
 * Security-relevant behaviour:
 * - the JS bridge is a WebMessageListener, so it can tell which origin and
 *   frame a call came from (see ShellBridge); it is never exposed through
 *   addJavascriptInterface, which every frame could call;
 * - the navigation policy in {@link #navigationClient} only loads the launcher
 *   and the servers the user saved, and sends everything else to the browser;
 * - a WebView whose renderer died is thrown away and the activity rebuilt,
 *   because no method on such a WebView is reliable.
 */
public class MainActivity extends BridgeActivity {

    /** Local launcher origin served by Capacitor (see capacitor.config.json). */
    private static final String LAUNCHER_URL = "https://localhost/";

    /** Page to reopen after the renderer died and the activity was rebuilt. */
    private static final String EXTRA_RESTORE_URL = "ai.papilot.app.restoreUrl";
    /** Background of the app error screen, matching the app's own window colour. */
    private static final int ERROR_BACKGROUND = 0xFF111318;

    /** The app error screen, built on first use and kept for the activity's life. */
    private View loadErrorPanel;
    private TextView loadErrorAddress;
    private TextView loadErrorReason;
    private String loadErrorUrl;

    /** Cap in bytes for a blob handed over by the page (kept in sync with ShellBridge). */
    private static final long MAX_BLOB_BYTES = 64L * 1024 * 1024;

    private ShellBridge shellBridge;

    /**
     * Last page the WebView started loading. Recorded while it is still alive:
     * after a renderer dies the only thing a WebView can be asked is to die.
     */
    private String currentUrl;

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

        shellBridge = new ShellBridge(webView);
        // Replacing Capacitor's client keeps its local-server and lifecycle
        // plumbing while adding the navigation policy and the app error screen.
        webView.setWebViewClient(new ShellWebViewClient());

        // A killed renderer (memory pressure while a PDF renders) otherwise
        // leaves a permanent white screen.
        getBridge().addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                return rebuildAfterRendererDeath();
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                downloadWithManager(url, userAgent, contentDisposition, mimeType);
            } else if (url != null && url.startsWith("blob:")) {
                downloadBlob(webView, url, contentDisposition, mimeType);
            } else {
                Toast.makeText(this, I18n.tr("This download is not supported in the app", "应用内不支持这种下载"), Toast.LENGTH_LONG).show();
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
                        .setMessage(I18n.tr("Leave Papilot, or connect to a different server?", "退出 Papilot，还是换一台服务器连接？"))
                        .setPositiveButton(I18n.tr("Exit", "退出"), (dialog, which) -> finish())
                        .setNeutralButton(I18n.tr("Change server", "换服务器"), (dialog, which) -> webView.loadUrl(LAUNCHER_URL))
                        .setNegativeButton(I18n.tr("Cancel", "取消"), null)
                        .show();
                }
            }
        );

        reopenAfterRebuild(webView);
    }

    /**
     * The rebuilt activity comes back with the page the user was on, so a
     * renderer crash looks like a reload instead of a trip to the launcher.
     */
    private void reopenAfterRebuild(WebView webView) {
        Intent intent = getIntent();
        String restore = intent.getStringExtra(EXTRA_RESTORE_URL);
        if (restore == null) return;
        intent.removeExtra(EXTRA_RESTORE_URL);
        // Only ever reopen a page the shell would have loaded anyway.
        if (!ServerOrigins.isLauncher(restore) && !ServerOrigins.isRegisteredServer(restore, shellBridge.origins())) return;
        webView.stopLoading();
        webView.loadUrl(restore);
    }

    /**
     * A WebView whose renderer is gone cannot be queried or reused: getUrl()
     * and loadUrl() do not do what they say. Drop it from the hierarchy so it
     * is never used again, remember where the user was, and rebuild the
     * activity, which creates a fresh WebView and a fresh bridge.
     *
     * <p>The detached WebView is destroyed by the activity's own teardown
     * (Bridge.onDestroy destroys a detached WebView); destroying it here as
     * well would destroy the same object twice.
     */
    private boolean rebuildAfterRendererDeath() {
        WebView webView = getBridge().getWebView();
        ViewGroup parent = (ViewGroup) webView.getParent();
        if (parent != null) parent.removeView(webView);
        getIntent().putExtra(EXTRA_RESTORE_URL, currentUrl != null ? currentUrl : LAUNCHER_URL);
        shellBridge.shutdown();
        recreate();
        return true;
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            hideSystemBars();
        }
    }

    @Override
    public void onDestroy() {
        if (shellBridge != null) shellBridge.shutdown();
        super.onDestroy();
    }

    private void hideSystemBars() {
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        controller.hide(WindowInsetsCompat.Type.systemBars());
    }

    /**
     * The navigation policy: inside the app only the launcher and the saved
     * servers. It watches the main frame too, so a failed load becomes the app's
     * own error screen.
     *
     * <p>Without that the WebView draws its raw net::ERR_* page ("the page at
     * https://localhost/ could not be loaded"), which names no Papilot step, gives
     * no way to change the address and looks like the app is broken.
     */
    private final class ShellWebViewClient extends BridgeWebViewClient {

        ShellWebViewClient() {
            super(getBridge());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (ServerOrigins.decideNavigation(url.toString(), currentUrl, shellBridge.origins()) == ServerOrigins.Navigation.IN_APP) {
                return false;
            }
            // Anything else leaves the app rather than being rendered in it.
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, url));
            } catch (ActivityNotFoundException e) {
                Toast.makeText(MainActivity.this, I18n.tr("This link cannot be opened", "无法打开这个链接"), Toast.LENGTH_LONG).show();
            }
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            currentUrl = url;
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
            return I18n.tr(
                "Papilot's own start page did not load, so the app cannot open. This usually means the installation is incomplete (a build without its bundled pages). Reinstall the app; if it keeps happening, report it with the app version.",
                "Papilot 自带的启动页没有加载成功，所以应用无法打开。这通常说明安装包不完整（打包时缺少内置页面）。请重新安装应用；如果仍然出现，请连同应用版本一起反馈。"
            );
        }
        String causes;
        switch (reason) {
            case REFUSED:
                causes = I18n.tr("Nothing is listening at that address: the server is not running, or the address or port is wrong.",
                    "这个地址上没有服务在监听：服务器没开，或者地址、端口不对。");
                break;
            case TIMEOUT:
                causes = I18n.tr("The server did not answer in time. This phone may not be on the same network as the computer.",
                    "服务器没有及时响应。这台手机可能和电脑不在同一个网络里。");
                break;
            case NO_HOST:
                causes = I18n.tr("That address could not be found. Check the name or IP address.",
                    "找不到这个地址。请核对域名或 IP 地址。");
                break;
            case SERVER_ERROR:
                causes = I18n.tr("The server answered with an error (HTTP 5xx). Check the terminal where Papilot runs.",
                    "服务器返回了错误（HTTP 5xx）。请检查运行 Papilot 的终端。");
                break;
            default:
                causes = I18n.tr("The server could not be reached. Check that the computer is on, Papilot is running, and this phone is on the same network for a LAN address.",
                    "连不上服务器。请检查电脑是否开机、Papilot 是否在运行；局域网地址还要确认手机和电脑在同一个网络。");
                break;
        }
        return causes + " " + I18n.tr("Tap Retry to try again, or Change server to use another address.",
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
        title.setText(I18n.tr("Cannot open the server", "无法打开服务器"));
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
        retry.setText(I18n.tr("Retry", "重试"));
        retry.setOnClickListener(view -> {
            String url = loadErrorUrl != null ? loadErrorUrl : LAUNCHER_URL;
            hideLoadError();
            getBridge().getWebView().loadUrl(url);
        });
        column.addView(retry);

        Button change = new Button(this);
        change.setText(I18n.tr("Change server", "换服务器"));
        change.setOnClickListener(view -> {
            hideLoadError();
            // Back to the launcher page: the saved list is there to edit, and the
            // failed page is dropped from history so Back does not return to it.
            getBridge().getWebView().clearHistory();
            getBridge().getWebView().loadUrl(LAUNCHER_URL);
        });
        column.addView(change);

        Button exit = new Button(this);
        exit.setText(I18n.tr("Exit", "退出"));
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
        Toast.makeText(this, I18n.tr("Downloading ", "正在下载 ") + fileName, Toast.LENGTH_SHORT).show();
    }

    /**
     * blob: URLs only exist inside the page, so read the blob there and hand
     * the bytes back in bounded chunks. Nothing but the bridge's own message
     * queue crosses the boundary, so a large file never has to fit in a single
     * message or on the UI thread.
     */
    private void downloadBlob(WebView webView, String url, String contentDisposition, String mimeType) {
        String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
        String script =
            "(function(){" +
            "var shell=window.PapilotShell;" +
            "if(!shell||!shell.postMessage){return;}" +
            "var id='dl'+Date.now()+Math.floor(Math.random()*100000);" +
            "function send(op,extra){var m={op:op,id:id};if(extra){for(var k in extra){m[k]=extra[k];}}shell.postMessage(JSON.stringify(m));}" +
            "send('downloadStart',{fileName:" + JSONObject.quote(fileName) + ",mimeType:" + JSONObject.quote(mimeType == null ? "" : mimeType) + "});" +
            "fetch(" + JSONObject.quote(url) + ")" +
            ".then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.blob();})" +
            ".then(function(b){" +
            "if(b.size>" + MAX_BLOB_BYTES + "){send('downloadFailed',{message:'file too large'});return;}" +
            "var reader=new FileReader();" +
            "reader.onloadend=function(){" +
            "var text=String(reader.result||'');var comma=text.indexOf(',');var data=comma<0?'':text.slice(comma+1);" +
            "var offset=0;var CHUNK=262144;" +
            "function pump(){" +
            "if(offset>=data.length){send('downloadFinish',{length:data.length});return;}" +
            "send('downloadChunk',{data:data.slice(offset,offset+CHUNK)});" +
            "offset+=CHUNK;" +
            "setTimeout(pump,0);" +
            "}" +
            "pump();" +
            "};" +
            "reader.onerror=function(){send('downloadFailed',{message:'the file could not be read'});};" +
            "reader.readAsDataURL(b);" +
            "})" +
            ".catch(function(e){send('downloadFailed',{message:String((e&&e.message)||e)});});" +
            "})();";
        webView.evaluateJavascript(script, null);
    }
}
