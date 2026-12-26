package ai.papilot.app;

import java.util.Set;

/** Chooses the URL to restore after a WebView renderer crash. */
final class ShellRecovery {

    private ShellRecovery() {}

    /**
     * Restore only the launcher or a page on a still-registered server. If the
     * user deleted the server (revoking its native whitelist entry) or the last
     * URL is not an http(s) page, fall back to the launcher instead of
     * reconnecting to an unauthorized origin.
     */
    static String recoveryUrl(String lastUrl, Set<String> registeredOrigins, String launcherUrl) {
        String fallback = launcherUrl == null || launcherUrl.isEmpty() ? ServerOrigins.LAUNCHER_ORIGIN : launcherUrl;
        if (lastUrl == null || lastUrl.trim().isEmpty()) return fallback;
        if (ServerOrigins.isLauncher(lastUrl)) return lastUrl;
        return ServerOrigins.isRegisteredServer(lastUrl, registeredOrigins) ? lastUrl : fallback;
    }
}