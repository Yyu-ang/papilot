package ai.papilot.app;

import java.util.Base64;

/**
 * Reassembles the base64 chunks a page sends for one download.
 *
 * Base64 encodes three bytes as four characters, so a chunk that does not end
 * on a four-character boundary leaves a tail only the next chunk completes.
 * Keeping that tail here means a transfer may be split anywhere - which is what
 * lets a large file move through bounded messages instead of one huge string.
 */
final class Base64Stream {

    private static final byte[] EMPTY = new byte[0];
    private static final Base64.Decoder DECODER = Base64.getDecoder();

    private final StringBuilder pending = new StringBuilder();

    /** Adds a chunk; returns the bytes that are complete now. */
    byte[] offer(String chunk) {
        if (chunk == null || chunk.isEmpty()) return EMPTY;
        pending.append(chunk);
        int whole = pending.length() - (pending.length() % 4);
        if (whole <= 0) return EMPTY;
        return take(whole);
    }

    /** Adds the last chunk (if any) and decodes whatever remains. */
    byte[] finish(String chunk) {
        if (chunk != null && !chunk.isEmpty()) pending.append(chunk);
        if (pending.length() == 0) return EMPTY;
        return take(pending.length());
    }

    /** Base64 characters still waiting for the rest of their quad. */
    int pendingLength() {
        return pending.length();
    }

    private byte[] take(int length) {
        String quad = pending.substring(0, length);
        pending.delete(0, length);
        // Throws IllegalArgumentException on anything that is not base64.
        return DECODER.decode(quad);
    }
}
