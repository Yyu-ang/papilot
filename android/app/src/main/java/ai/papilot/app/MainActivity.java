package ai.papilot.app;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.Context;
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
                Toast.makeText(this, "This download is not supported in the app", Toast.LENGTH_LONG).show();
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
                        .setMessage("Leave Papilot, or connect to a different server?")
                        .setPositiveButton("Exit", (dialog, which) -> finish())
                        .setNeutralButton("Change server", (dialog, which) -> webView.loadUrl(LAUNCHER_URL))
                        .setNegativeButton("Cancel", null)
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
        Toast.makeText(this, "Downloading " + fileName, Toast.LENGTH_SHORT).show();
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

        @JavascriptInterface
        public void saveBase64File(String fileName, String mimeType, String base64) {
            runOnUiThread(() -> {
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
                    Toast.makeText(MainActivity.this, "Downloaded " + safeName, Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface
        public void downloadFailed(String message) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, "Download failed: " + message, Toast.LENGTH_LONG).show());
        }
    }
}
