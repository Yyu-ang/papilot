package ai.papilot.app;

import java.net.URI;
import java.util.Locale;
import java.util.Set;

/**
 * Origin bookkeeping for the JS download bridge.
 *
 * The WebView may navigate anywhere (allowNavigation is "*"), so the
 * PapilotShell bridge must not trust whichever page happens to call it.
 * Only the bundled launcher page (https://localhost) may register the
 * origins of servers the user saved there; bridge calls are honoured
 * only while the WebView is showing one of those origins. Pure logic,
 * no Android types, so it is unit-testable on the host.
 */
final class ServerOrigins {

    /** Origin of the bundled launcher page served by Capacitor. */
    static final String LAUNCHER_ORIGIN = "https://localhost:443";

    private ServerOrigins() {}

    /** Normalized "scheme://host:port" for an http(s) URL, or null. */
    static String originOf(String url) {
        if (url == null) return null;
        try {
            URI uri = new URI(url.trim());
            String scheme = uri.getScheme();
            if (scheme == null) return null;
            scheme = scheme.toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) return null;
            String host = uri.getHost();
            if (host == null || host.isEmpty()) return null;
            int port = uri.getPort();
            if (port < 0) port = scheme.equals("https") ? 443 : 80;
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
}
