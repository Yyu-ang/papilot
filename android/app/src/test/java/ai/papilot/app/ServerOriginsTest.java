package ai.papilot.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Collections;
import java.util.HashSet;
import org.junit.Test;

/** The download bridge trusts only origins the launcher registered. */
public class ServerOriginsTest {

    @Test
    public void originOfNormalizesSchemeHostAndDefaultPort() {
        assertEquals("http://192.168.1.20:7275", ServerOrigins.originOf("http://192.168.1.20:7275/papers"));
        assertEquals("https://example.com:443", ServerOrigins.originOf("HTTPS://Example.COM/path?q=1"));
        assertEquals("http://example.com:80", ServerOrigins.originOf("http://example.com"));
    }

    @Test
    public void originOfRejectsNonHttpAndMalformed() {
        assertNull(ServerOrigins.originOf(null));
        assertNull(ServerOrigins.originOf(""));
        assertNull(ServerOrigins.originOf("blob:https://example.com/id"));
        assertNull(ServerOrigins.originOf("file:///etc/passwd"));
        assertNull(ServerOrigins.originOf("not a url"));
    }

    @Test
    public void onlyLauncherMayRegister() {
        assertTrue(ServerOrigins.isLauncher("https://localhost/"));
        assertTrue(ServerOrigins.isLauncher("https://localhost/index.html"));
        assertFalse(ServerOrigins.isLauncher("http://localhost/"));
        assertFalse(ServerOrigins.isLauncher("https://localhost.evil.example/"));
        assertFalse(ServerOrigins.isLauncher("http://192.168.1.20:7275/"));
    }

    @Test
    public void bridgeAcceptsOnlyRegisteredOrigins() {
        HashSet<String> registered = new HashSet<>(Collections.singleton("http://192.168.1.20:7275"));
        assertTrue(ServerOrigins.isRegisteredServer("http://192.168.1.20:7275/papers/1", registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.168.1.20:9999/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://192.168.1.20:7275/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://evil.example/", registered));
        assertFalse(ServerOrigins.isRegisteredServer("https://localhost/", registered));
        assertFalse(ServerOrigins.isRegisteredServer(null, registered));
        assertFalse(ServerOrigins.isRegisteredServer("http://192.168.1.20:7275/", null));
    }
}
