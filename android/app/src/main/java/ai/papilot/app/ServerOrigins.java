package ai.papilot.app;

import java.net.URI;
import java.util.Collection;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Origin bookkeeping and navigation policy for the Android shell.
 *
 * The WebView shows the bundled launcher page and whatever servers the user
 * saved there, so nothing may trust the URL the WebView happens to report:
 * a bridge call is authorized by the origin the caller actually came from (see
 * ShellBridge), and a navigation is decided from the address being opened.
 *
 * Pure string/URI logic with no Android types, so the host unit tests
 * (android/app/src/test) cover it without an emulator.
 */
final class ServerOrigins {

    /** Origin of the bundled launcher page Capacitor serves (see capacitor.config.json). */
    static final String LAUNCHER_ORIGIN = "https://localhost:443";

    /** Origin rule for the launcher: scheme + host, any port. */
    static final String LAUNCHER_RULE = "https://localhost";

    /** What the shell does with a navigation the WebView asks to perform. */
    enum Navigation {
        /** Load it inside the WebView. */
        IN_APP,
        /** Hand it to the system browser instead. */
        EXTERNAL
    }

    private ServerOrigins() {}

    /** Lowercase scheme of a URL, or "" when it has none. */
    static String schemeOf(String url) {
        if (url == null) return "";
        String trimmed = url.trim();
        int colon = trimmed.indexOf(':');
        if (colon <= 0) return "";
        String scheme = trimmed.substring(0, colon);
        for (int i = 0; i < scheme.length(); i++) {
            char c = scheme.charAt(i);
            boolean valid = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                || (i > 0 && ((c >= '0' && c <= '9') || c == '+' || c == '.' || c == '-'));
            if (!valid) return "";
        }
        return scheme.toLowerCase(Locale.ROOT);
    }

    /**
     * Normalized "scheme://host:port" for an http(s) URL, or null. Rejects
     * anything that is not a plain http(s) origin, including URLs that carry
     * credentials, so an address such as http://user:pw@host/ can never be
     * registered as the host it happens to point at.
     */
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
            return scheme + "://" + host.toLowerCase(Locale.ROOT) + ":" + port;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Origin rule for a WebMessageListener ("scheme://host", no port). Rules
     * scope which frames get the bridge object; per-message checks use the
     * exact origin, because the registered set can change while a page is open.
     */
    static String ruleOf(String url) {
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
            return scheme + "://" + host.toLowerCase(Locale.ROOT);
        } catch (Exception e) {
            return null;
        }
    }

    static boolean isLauncher(String urlOrOrigin) {
        return LAUNCHER_ORIGIN.equals(originOf(urlOrOrigin));
    }

    static boolean isRegisteredServer(String urlOrOrigin, Set<String> registeredOrigins) {
        String origin = originOf(urlOrOrigin);
        return origin != null && registeredOrigins != null && registeredOrigins.contains(origin);
    }

    /** Normalized origins of a server list; entries that are not usable are dropped. */
    static Set<String> originsOf(Collection<String> urls) {
        Set<String> origins = new LinkedHashSet<>();
        if (urls == null) return origins;
        for (String url : urls) {
            String origin = originOf(url);
            if (origin != null) origins.add(origin);
        }
        return origins;
    }

    /** Origin rules for a set of origins, launcher included. */
    static Set<String> rulesOf(Set<String> origins) {
        Set<String> rules = new LinkedHashSet<>();
        rules.add(LAUNCHER_RULE);
        if (origins != null) {
            for (String origin : origins) {
                String rule = ruleOf(origin);
                if (rule != null) rules.add(rule);
            }
        }
        return rules;
    }

    /**
     * Navigation policy.
     *
     * <p>Only two kinds of page may load inside the shell: the bundled launcher
     * and the servers the user saved in it. Everything else - a different host,
     * another port, a non-http scheme such as {@code intent://} - is handed to
     * the system browser (or dropped) instead of being loaded in the app.
     *
     * <p>{@code pageUrl} is the page the user is on right now, which is only
     * used for one exception: the launcher is trusted code that was bundled with
     * the app, and it navigates to the address the user just typed, so a
     * navigation it starts may go to a server that is being registered in the
     * same instant.
     */
    static Navigation decideNavigation(String targetUrl, String pageUrl, Set<String> registeredOrigins) {
        String scheme = schemeOf(targetUrl);
        if (scheme.equals("http") || scheme.equals("https")) {
            String origin = originOf(targetUrl);
            if (origin == null) return Navigation.EXTERNAL;
            if (LAUNCHER_ORIGIN.equals(origin)) return Navigation.IN_APP;
            if (registeredOrigins != null && registeredOrigins.contains(origin)) return Navigation.IN_APP;
            if (isLauncher(pageUrl)) return Navigation.IN_APP;
            return Navigation.EXTERNAL;
        }
        // Documents the page itself creates (a blob: download, an about:blank
        // popup) stay in the WebView; every other scheme goes to the system
        // browser rather than being loaded as a page.
        if (scheme.equals("blob") || scheme.equals("data") || scheme.equals("about")) return Navigation.IN_APP;
        return Navigation.EXTERNAL;
    }
}
