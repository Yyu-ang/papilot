package ai.papilot.app;

import static org.junit.Assert.assertEquals;

import java.util.Collections;
import java.util.Set;
import org.junit.Test;

public class ShellRecoveryTest {

    private static final String LAUNCHER = "https://localhost/";

    @Test
    public void restoresRegisteredServerPage() {
        Set<String> registered = ServerOrigins.originsOf(Collections.singletonList("http://192.0.2.10:7275"));
        assertEquals(
            "http://192.0.2.10:7275/papers/1?tab=pdf",
            ShellRecovery.recoveryUrl("http://192.0.2.10:7275/papers/1?tab=pdf", registered, LAUNCHER));
        assertEquals(LAUNCHER, ShellRecovery.recoveryUrl(LAUNCHER, registered, LAUNCHER));
    }

    @Test
    public void fallsBackToLauncherAfterServerDeletionOrBadUrl() {
        Set<String> registered = ServerOrigins.originsOf(Collections.singletonList("https://connect.example"));
        assertEquals(LAUNCHER, ShellRecovery.recoveryUrl("http://192.0.2.10:7275/papers", registered, LAUNCHER));
        assertEquals(LAUNCHER, ShellRecovery.recoveryUrl("javascript:alert(1)", registered, LAUNCHER));
        assertEquals(LAUNCHER, ShellRecovery.recoveryUrl(null, registered, LAUNCHER));
        assertEquals(LAUNCHER, ShellRecovery.recoveryUrl("", Collections.emptySet(), LAUNCHER));
    }
}