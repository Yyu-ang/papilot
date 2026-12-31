package ai.papilot.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.webkit.WebViewClient;
import org.junit.Test;

/**
 * The app error screen has to answer one question correctly: is this failure the
 * whole page (show the app screen, never the raw net::ERR_* page), or something
 * the page can live with (leave it alone).
 *
 * <p>The error codes are the WebView's own constants; they are ints, so the test
 * runs on the host without an emulator.
 */
public class LoadFailureTest {

    @Test
    public void refusedConnectionIsTheRefusedCase() {
        // net::ERR_CONNECTION_REFUSED (what a missing local page shows) and other
        // refused/closed connections both arrive as ERROR_CONNECT.
        assertEquals(LoadFailure.Reason.REFUSED, LoadFailure.reasonOf(WebViewClient.ERROR_CONNECT, ""));
    }

    @Test
    public void timeoutAndMissingHostHaveTheirOwnWording() {
        assertEquals(LoadFailure.Reason.TIMEOUT, LoadFailure.reasonOf(WebViewClient.ERROR_TIMEOUT, ""));
        assertEquals(LoadFailure.Reason.NO_HOST, LoadFailure.reasonOf(WebViewClient.ERROR_HOST_LOOKUP, ""));
    }

    @Test
    public void anythingUnknownIsUnreachable() {
        // TLS failures, unsupported schemes, and codes this app has never seen.
        assertEquals(LoadFailure.Reason.UNREACHABLE, LoadFailure.reasonOf(WebViewClient.ERROR_FAILED_SSL_HANDSHAKE, ""));
        assertEquals(LoadFailure.Reason.UNREACHABLE, LoadFailure.reasonOf(WebViewClient.ERROR_UNSUPPORTED_SCHEME, ""));
        assertEquals(LoadFailure.Reason.UNREACHABLE, LoadFailure.reasonOf(-12345, "net::ERR_SOMETHING_NEW"));
    }

    @Test
    public void onlyAMainFrameFailureIsAWholePageFailure() {
        assertTrue(LoadFailure.isWholePageFailure(true));
        // A missing image, font or script must not take the page down.
        assertFalse(LoadFailure.isWholePageFailure(false));
    }

    @Test
    public void serverErrorsAreReplacedButClientErrorsStay() {
        // 5xx: the server is broken, the app explains it.
        assertTrue(LoadFailure.replacesHttpError(true, 500));
        assertTrue(LoadFailure.replacesHttpError(true, 503));
        // 4xx is the server's own page: LAN pairing, permission notices, and so on.
        assertFalse(LoadFailure.replacesHttpError(true, 400));
        assertFalse(LoadFailure.replacesHttpError(true, 401));
        assertFalse(LoadFailure.replacesHttpError(true, 403));
        assertFalse(LoadFailure.replacesHttpError(true, 404));
        // A subresource answering 500 is not the page's problem.
        assertFalse(LoadFailure.replacesHttpError(false, 500));
    }
}
