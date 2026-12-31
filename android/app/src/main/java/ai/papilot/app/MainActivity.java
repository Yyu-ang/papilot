package ai.papilot.app;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.URLUtil;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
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
        // plumbing while adding the navigation policy on top.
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

    /** The navigation policy: inside the app only the launcher and the saved servers. */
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
        }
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
