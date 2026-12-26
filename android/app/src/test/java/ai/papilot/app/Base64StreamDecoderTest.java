package ai.papilot.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Random;
import org.junit.Test;

public class Base64StreamDecoderTest {

    private static byte[] decode(String input) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Base64StreamDecoder.decode(input, 1024 * 1024, out);
        return out.toByteArray();
    }

    @Test
    public void decodesStandardBase64WithAndWithoutPadding() throws IOException {
        assertArrayEquals("Man".getBytes(StandardCharsets.UTF_8), decode("TWFu"));
        assertArrayEquals("Ma".getBytes(StandardCharsets.UTF_8), decode("TWE="));
        assertArrayEquals("M".getBytes(StandardCharsets.UTF_8), decode("TQ=="));
        assertEquals(0, decode("").length);
    }

    @Test
    public void decodesLargePayloadMatchingJdkBase64() throws IOException {
        byte[] data = new byte[200_003];
        new Random(7).nextBytes(data);
        String encoded = Base64.getEncoder().encodeToString(data);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        long written = Base64StreamDecoder.decode(encoded, data.length, out);
        assertEquals(data.length, written);
        assertArrayEquals(data, out.toByteArray());
    }

    @Test
    public void rejectsMalformedBase64AndOversizedFiles() {
        assertThrows(IOException.class, () -> decode("T*Fu"));
        assertThrows(IOException.class, () -> decode("TWF"));
        assertThrows(IOException.class, () -> decode("T=Fu"));
        assertThrows(IOException.class, () -> decode("TWFu="));
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        assertThrows(IOException.class, () -> Base64StreamDecoder.decode("TWFu", 2, out));
        assertTrue(out.size() <= 2);
    }
}