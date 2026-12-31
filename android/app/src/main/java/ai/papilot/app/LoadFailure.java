package ai.papilot.app;

import android.webkit.WebViewClient;

/**
 * Why a page could not be loaded, and whether the app should put its own error
 * screen in front of the WebView's raw net::ERR_* page.
 *
 * <p>Pure logic with no view code, so the host unit tests
 * (android/app/src/test) cover the mapping and the main-frame rule without an
 * emulator.
 */
final class LoadFailure {

    /** Plain-language categories the error screen can explain. */
    enum Reason {
        /** Nothing is listening at that address and port. */
        REFUSED,
        /** Something is there but did not answer in time. */
        TIMEOUT,
        /** The address does not resolve. */
        NO_HOST,
        /** The server answered, but with an error. */
        SERVER_ERROR,
        /** No network, TLS failure, unsupported scheme, or anything unknown. */
        UNREACHABLE
    }

    private LoadFailure() {}

    /**
     * Category for a WebView error code (see {@code WebViewClient.ERROR_*}).
     *
     * <p>The description is only used as a last resort: a Chromium error message
     * is developer-facing and is never shown on its own to the user.
     */
    static Reason reasonOf(int errorCode, String description) {
        switch (errorCode) {
            case WebViewClient.ERROR_TIMEOUT:
                return Reason.TIMEOUT;
            case WebViewClient.ERROR_HOST_LOOKUP:
                return Reason.NO_HOST;
            case WebViewClient.ERROR_CONNECT:
                // Chromium reports a refused or closed connection here, which is
                // also what a missing address looks like on a phone.
                return Reason.REFUSED;
            default:
                return Reason.UNREACHABLE;
        }
    }

    /**
     * Whether an HTTP error should be replaced by the app error screen. Only a
     * server error (5xx) is: a 4xx response is the server's own page - the LAN
     * pairing page, a permission notice - and has to stay visible.
     */
    static boolean replacesHttpError(boolean isForMainFrame, int statusCode) {
        return isForMainFrame && statusCode >= 500;
    }

    /**
     * Whether a failure concerns the whole page. Only main-frame failures are
     * shown by the app; a missing image, font or script must not take the page
     * down with it.
     */
    static boolean isWholePageFailure(boolean isForMainFrame) {
        return isForMainFrame;
    }
}
