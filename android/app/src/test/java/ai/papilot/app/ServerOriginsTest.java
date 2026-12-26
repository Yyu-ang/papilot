package ai.papilot.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;

/** The download bridge trusts only the launcher and registered main-frame origins. */
public class ServerOriginsTest {

    @Test
    public void originOfNormalizesSchemeHostAndDefaultPort() {
        assertEquals("http://192.0.2.10:7275", ServerOrigins.originOf("http://192.0.2.10:7275/papers"));
        assertEquals("https://example.com:443", ServerOrigins.originOf("HTTPS://Example.COM/path?q=1"));
        assertEquals("http://example.com:80", ServerOrigins.originOf("http://example.com"));
    }

    @Test
    public void originOfRejectsNonHttpMalformedAndUserInfo() {
        assertNull(ServerOrigins.originOf(null));
        assertNull(ServerOrigins.originOf(""));
        assertNull(ServerOrigins.originOf("blob:https://example.com/id"));
        assertNull(ServerOrigins.originOf("file:///etc/passwd"));
        assertNull(ServerOrigins.originOf("not a url"));
        assertNull(ServerOrigins.originOf("http://user:pass@example.com/"));
    }

    @Test
    public void onlyLauncherMayRegister() {
        assertTrue(ServerOrigins.isLauncher("https://localhost/"));
        assertTrue(ServerOrigins.isLauncher("https://localhost/index.html"));
        assertFalse(ServerOrigins.isLauncher("http://localhost/"));
        assertFalse(ServerOrigins.isLauncher("https://localhost.evil.example/"));
        assertFalse(ServerOrigins.isLauncher("http://192.0.2.10:7275/"));
    }

    @Test
    public void bridgeAcceptsOnlyRegisteredOrigins() {
        HashSet<String> registered = new HashSet<>(Collections.singleton("http://192.0.2.10:7275"));
        assertTrue(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/papers/1", registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10:9999/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://192.0.2.10:7275/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://evil.example/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://localhost/", registered));
        assertFalse(ServerOrigins.isRegisteredServer(null, registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/", null));
    }

    @Test
    public void syncReplacesTheWholeWhitelistAndRevokesDeletedServers() {
        Set<String> synced = ServerOrigins.originsOf(Arrays.asList(
            "http://192.0.2.10:7275", "https://connect.example/", "https://localhost/", "not a url"));
        assertEquals(new HashSet<>(Arrays.asList("http://192.0.2.10:7275", "https://connect.example:443")), synced);
        // Deletion/reset sends the complete remaining list; removed origins are gone.
        Set<String> afterDelete = ServerOrigins.originsOf(Collections.singletonList("https://connect.example/"));
        assertFalse(afterDelete.contains("http://192.0.2.10:7275"));
        assertTrue(ServerOrigins.isRegisteredServer("https://connect.example/page", afterDelete));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.0.2.10:7275/page", afterDelete));
        assertTrue(ServerOrigins.originsOf(Collections.emptyList()).isEmpty());
    }

    @Test
    public void bridgeChecksSourceOriginAndMainFrameNotJustTopLevelUrl() {
        Set<String> registered = ServerOrigins.originsOf(Collections.singletonList("http://192.0.2.10:7275"));
        assertTrue(ServerOrigins.mayRegisterServers("https://localhost", true));
        assertFalse(ServerOrigins.mayRegisterServers("https://localhost", false));
        assertFalse(ServerOrigins.mayRegisterServers("http://192.0.2.10:7275", true));
        assertFalse(ServerOrigins.mayRegisterServers("https://evil.example", true));
        assertTrue(ServerOrigins.mayUseDownloadBridge("http://192.0.2.10:7275", true, registered));
        assertFalse(ServerOrigins.mayUseDownloadBridge("http://192.0.2.10:7275", false, registered));
        assertFalse(ServerOrigins.mayUseDownloadBridge("https://evil.example", true, registered));
        assertFalse(ServerOrigins.mayUseDownloadBridge("https://localhost", true, registered));
        assertFalse(ServerOrigins.mayUseDownloadBridge(null, true, registered));
    }
}