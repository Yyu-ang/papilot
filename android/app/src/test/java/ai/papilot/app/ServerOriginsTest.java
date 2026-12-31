package ai.papilot.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Set;
import org.junit.Test;

/**
 * The download bridge trusts only the origins the launcher registered, and the
 * navigation policy keeps everything else out of the WebView.
 *
 * <p>These decisions are the ones ShellBridge makes from the origin and frame
 * the WebMessageListener reports, so the tests cover the source-origin rules
 * rather than the URL of the top-level page.
 */
public class ServerOriginsTest {

    private static Set<String> origins(String... urls) {
        return ServerOrigins.originsOf(Arrays.asList(urls));
    }

    @Test
    public void originOfNormalizesSchemeHostAndDefaultPort() {
        assertEquals("http://192.0.2.10:7275", ServerOrigins.originOf("http://192.0.2.10:7275/papers"));
        assertEquals("https://example.com:443", ServerOrigins.originOf("HTTPS://Example.COM/path?q=1"));
        assertEquals("http://example.com:80", ServerOrigins.originOf("http://example.com"));
        // An origin is scheme, host and port: the path is irrelevant.
        assertEquals(ServerOrigins.originOf("http://example.com:8080/a"), ServerOrigins.originOf("http://example.com:8080/b?x=1#y"));
    }

    @Test
    public void originOfRejectsNonHttpAndMalformed() {
        assertNull(ServerOrigins.originOf(null));
        assertNull(ServerOrigins.originOf(""));
        assertNull(ServerOrigins.originOf("blob:https://example.com/id"));
        assertNull(ServerOrigins.originOf("file:///etc/passwd"));
        assertNull(ServerOrigins.originOf("intent://scan/#Intent;scheme=papilot;end"));
        assertNull(ServerOrigins.originOf("not a url"));
    }

    @Test
    public void originOfRejectsCredentials() {
        // A URL with credentials must never be registered as the host it points at.
        assertNull(ServerOrigins.originOf("http://user:pass@192.0.2.10:7275/"));
        assertNull(ServerOrigins.originOf("https://token@example.com/"));
    }

    @Test
    public void onlyLauncherMayChangeTheServerList() {
        assertTrue(ServerOrigins.isLauncher("https://localhost/"));
        assertTrue(ServerOrigins.isLauncher("https://localhost/index.html"));
        assertTrue(ServerOrigins.isLauncher("https://localhost:443/"));
        assertFalse(ServerOrigins.isLauncher("http://localhost/"));
        assertFalse(ServerOrigins.isLauncher("https://localhost.evil.example/"));
        assertFalse(ServerOrigins.isLauncher("https://localhost@evil.example/"));
        assertFalse(ServerOrigins.isLauncher("http://192.0.2.10:7275/"));
    }

    @Test
    public void bridgeAcceptsOnlyRegisteredOrigins() {
        HashSet<String> registered = new HashSet<>(Collections.singleton("http://192.0.2.10:7275"));
        assertTrue(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/papers/1", registered));
        assertTrue(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275", registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10:9999/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://192.0.2.10:7275/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://evil.example/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://evil.example/?next=http://192.0.2.10:7275", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://localhost/", registered));
        assertFalse(ServerOrigins.isRegisteredServer(null, registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/", null));
    }

    @Test
    public void replacingTheListRevokesRemovedServers() {
        // The launcher pushes its whole list; a server that is no longer in it
        // loses its authorization instead of staying registered forever.
        Set<String> registered = origins("http://192.0.2.10:7275", "https://papilot.example.com");
        assertTrue(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/x", registered));

        registered = origins("https://papilot.example.com");
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/x", registered));
        assertTrue(ServerOrigins.isRegisteredServer("https://papilot.example.com/x", registered));

        // An edit that points the same entry at another address revokes the old one.
        registered = origins("https://papilot.example.com/elsewhere");
        assertTrue(ServerOrigins.isRegisteredServer("https://papilot.example.com/y", registered));

        registered = origins();
        assertFalse(ServerOrigins.isRegisteredServer("https://papilot.example.com/y", registered));
    }

    @Test
    public void originsOfKeepsOnlyUsableAddresses() {
        // The launcher always sends absolute http(s) URLs; anything else is dropped.
        Set<String> registered = origins(
            "http://192.0.2.10:7275/",
            "https://papilot.example.com/",
            "not a url",
            "ftp://example.com",
            "http://user:pass@example.com/"
        );
        assertEquals(2, registered.size());
        assertTrue(registered.contains("http://192.0.2.10:7275"));
        assertTrue(registered.contains("https://papilot.example.com:443"));
    }

    @Test
    public void navigationStaysInAppOnlyForLauncherAndSavedServers() {
        Set<String> registered = origins("http://192.0.2.10:7275");
        assertEquals(ServerOrigins.Navigation.IN_APP, ServerOrigins.decideNavigation("https://localhost/", null, registered));
        assertEquals(ServerOrigins.Navigation.IN_APP, ServerOrigins.decideNavigation("http://192.0.2.10:7275/papers", "https://localhost/", registered));
        // Anything else is handed to the system browser.
        assertEquals(ServerOrigins.Navigation.EXTERNAL, ServerOrigins.decideNavigation("https://evil.example/", "http://192.0.2.10:7275/", registered));
        assertEquals(ServerOrigins.Navigation.EXTERNAL, ServerOrigins.decideNavigation("http://192.0.2.10:9999/", "http://192.0.2.10:7275/", registered));
        assertEquals(ServerOrigins.Navigation.EXTERNAL, ServerOrigins.decideNavigation("https://192.0.2.10:7275/", "http://192.0.2.10:7275/", registered));
        assertEquals(ServerOrigins.Navigation.EXTERNAL, ServerOrigins.decideNavigation("http://192.0.2.10:7275.evil.example/", "https://localhost/", registered));
        // Non-http schemes never load as a page; documents the page made itself do.
        assertEquals(ServerOrigins.Navigation.EXTERNAL, ServerOrigins.decideNavigation("intent://scan/#Intent;scheme=p;end", "https://localhost/", registered));
        assertEquals(ServerOrigins.Navigation.EXTERNAL, ServerOrigins.decideNavigation("javascript:alert(1)", "https://localhost/", registered));
        assertEquals(ServerOrigins.Navigation.IN_APP, ServerOrigins.decideNavigation("blob:https://localhost/1234", "https://localhost/", registered));
        assertEquals(ServerOrigins.Navigation.IN_APP, ServerOrigins.decideNavigation("data:text/html,hi", "https://localhost/", registered));
    }

    @Test
    public void launcherMayOpenTheAddressTheUserJustTyped() {
        // The launcher is trusted code bundled with the app: it navigates to the
        // address the user entered, which the native allowlist may not have seen
        // yet when the navigation starts.
        assertEquals(ServerOrigins.Navigation.IN_APP,
            ServerOrigins.decideNavigation("http://192.0.2.10:7275/", "https://localhost/", origins()));
        assertEquals(ServerOrigins.Navigation.EXTERNAL,
            ServerOrigins.decideNavigation("http://192.0.2.10:7275/", "http://other.example:7275/", origins()));
    }

    @Test
    public void ruleSetAlwaysCoversTheLauncher() {
        assertTrue(ServerOrigins.rulesOf(origins()).contains("https://localhost"));
        Set<String> rules = ServerOrigins.rulesOf(origins("http://192.0.2.10:7275", "https://papilot.example.com/"));
        assertTrue(rules.contains("https://localhost"));
        assertTrue(rules.contains("http://192.0.2.10"));
        assertTrue(rules.contains("https://papilot.example.com"));
        // A listener rule has no port: it scopes the host the bridge object is injected into.
        assertFalse(rules.contains("http://192.0.2.10:7275"));
    }
}
