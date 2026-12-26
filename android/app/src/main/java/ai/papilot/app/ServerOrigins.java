package ai.papilot.app;

import java.net.URI;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Origin bookkeeping and bridge authorization.
 *
 * The WebView may navigate to user-controlled servers, so the PapilotShell
 * WebMessage bridge must validate both the calling frame's actual origin and
 * that it is the main frame. Only the bundled launcher (https://localhost)
 * may replace the server list; downloads are accepted only from the main
 * frame of a registered server origin. Pure logic, no Android types, so it
 * is unit-testable on the host.
 */
final class ServerOrigins {

    /** Origin of the bundled launcher page served by Capacitor. */
    static final String LAUNCHER_ORIGIN = "https://localhost:443";

    private ServerOrigins() {}

    /** Normalized "scheme://host:port" for an http(s) URL without userinfo, or null. */
    static String originOf(String url) {
        if (url == null) return null;
        try {
            URI uri = new URI(url.trim());
            String scheme = uri.getScheme();
            if (scheme == null) return null;
            scheme = scheme.toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) return null;
            if (uri.getRawUserInfo() != null) return null;
            String host = uri.getHost();
            if (host == null || host.isEmpty()) return null;
            int port = uri.getPort();
            if (port < 0) port = scheme.equals("https") ? 443 : 80;
            if (port < 1 || port > 65535) return null;
            return scheme + "://" + host.toLowerCase(Locale.ROOT) + ":" + port;
        } catch (Exception e) {
            return null;
        }
    }

    static boolean isLauncher(String currentUrl) {
        return LAUNCHER_ORIGIN.equals(originOf(currentUrl));
    }

    static boolean isRegisteredServer(String currentUrl, Set<String> registeredOrigins) {
        String origin = originOf(currentUrl);
        return origin != null && registeredOrigins != null && registeredOrigins.contains(origin);
    }

    /** Exact whitelist derived from the launcher's saved server URLs. */
    static Set<String> originsOf(Iterable<String> urls) {
        Set<String> origins = new HashSet<>();
        if (urls == null) return origins;
        for (String url : urls) {
            String origin = originOf(url);
            if (origin != null && !LAUNCHER_ORIGIN.equals(origin)) origins.add(origin);
        }
        return origins;
    }

    /** Only the main frame of the bundled launcher may replace the whitelist. */
    static boolean mayRegisterServers(String sourceOrigin, boolean isMainFrame) {
        return isMainFrame && LAUNCHER_ORIGIN.equals(originOf(sourceOrigin));
    }

    /** Only the main frame of a still-registered server may use download bridge calls. */
    static boolean mayUseDownloadBridge(String sourceOrigin, boolean isMainFrame, Set<String> registeredOrigins) {
        if (!isMainFrame || sourceOrigin == null || registeredOrigins == null) return false;
        String origin = originOf(sourceOrigin);
        return origin != null && registeredOrigins.contains(origin);
    }
}