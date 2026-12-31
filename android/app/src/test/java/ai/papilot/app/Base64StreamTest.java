package ai.papilot.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import org.junit.Test;

/**
 * A download arrives in chunks whose boundaries have nothing to do with the
 * base64 quads, so the buffer has to carry the remainder between messages.
 */
public class Base64StreamTest {

    private static String base64Of(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    private static String textOf(byte[] bytes) {
        return new String(bytes, StandardCharsets.UTF_8);
    }

    @Test
    public void oneChunkDecodesAtOnce() {
        Base64Stream stream = new Base64Stream();
        assertArrayEquals("papilot".getBytes(StandardCharsets.UTF_8), stream.offer(base64Of("papilot")));
        assertEquals(0, stream.pendingLength());
        assertArrayEquals(new byte[0], stream.finish(null));
    }

    @Test
    public void aSplitQuadWaitsForTheNextChunk() {
        String encoded = base64Of("a longer file body than one quad");
        Base64Stream stream = new Base64Stream();
        StringBuilder decoded = new StringBuilder();
        // Split everywhere: one character at a time, so no chunk boundary lines
        // up with a quad.
        for (int i = 0; i < encoded.length(); i++) {
            decoded.append(textOf(stream.offer(encoded.substring(i, i + 1))));
        }
        decoded.append(textOf(stream.finish(null)));
        assertEquals("a longer file body than one quad", decoded.toString());
        assertEquals(0, stream.pendingLength());
    }

    @Test
    public void arbitraryChunkSizesReassemble() {
        StringBuilder source = new StringBuilder();
        for (int i = 0; i < 500; i++) source.append("chunk-").append(i).append(';');
        String encoded = base64Of(source.toString());
        Base64Stream stream = new Base64Stream();
        StringBuilder decoded = new StringBuilder();
        int offset = 0;
        int size = 1;
        while (offset < encoded.length()) {
            int end = Math.min(encoded.length(), offset + size);
            decoded.append(textOf(stream.offer(encoded.substring(offset, end))));
            offset = end;
            size = size == 262144 ? 7 : size * 2;
        }
        decoded.append(textOf(stream.finish(null)));
        assertEquals(source.toString(), decoded.toString());
    }

    @Test
    public void paddingIsAcceptedAtTheEndOnly() {
        String encoded = base64Of("ab");
        assertEquals(4, encoded.length());
        Base64Stream stream = new Base64Stream();
        // The final chunk is the only one that may carry '=' padding.
        assertArrayEquals(new byte[0], stream.offer(encoded.substring(0, 3)));
        assertArrayEquals("ab".getBytes(StandardCharsets.UTF_8), stream.finish(encoded.substring(3)));
        assertEquals(0, stream.pendingLength());
    }

    @Test
    public void anythingElseIsCorrupt() {
        Base64Stream stream = new Base64Stream();
        assertThrows(IllegalArgumentException.class, () -> stream.offer("not base64 at all!"));
        Base64Stream empty = new Base64Stream();
        assertArrayEquals(new byte[0], empty.offer(""));
        assertArrayEquals(new byte[0], empty.finish(null));
    }
}
