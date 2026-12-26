package ai.papilot.app;

import java.io.IOException;
import java.io.OutputStream;

/**
 * Streaming standard base64 (RFC 4648) decoder from a CharSequence into an
 * OutputStream. Used for blob downloads so decoding/writing can run on a
 * background thread without allocating a second full-size byte array.
 */
final class Base64StreamDecoder {

    private static final int BUFFER_SIZE = 16 * 1024;

    private Base64StreamDecoder() {}

    static long decode(CharSequence input, long maxBytes, OutputStream out) throws IOException {
        if (input == null) throw new IOException("Missing base64 data");
        if (out == null) throw new IOException("Missing output stream");
        int len = input.length();
        if (len == 0) return 0;
        byte[] buffer = new byte[BUFFER_SIZE];
        int buffered = 0;
        long total = 0;
        int[] quad = new int[4];
        int pos = 0;
        int i = 0;
        while (i < len) {
            char c = input.charAt(i++);
            if (c == '=') {
                int pad = 1;
                if (i < len && input.charAt(i) == '=') {
                    pad++;
                    i++;
                }
                if (i != len) throw new IOException("Invalid base64 padding");
                if (pos == 2 && pad == 2) {
                    if (total + 1 > maxBytes) throw new IOException("File too large");
                    buffer[buffered++] = (byte) ((quad[0] << 2) | (quad[1] >> 4));
                    total++;
                } else if (pos == 3 && pad == 1) {
                    if (total + 2 > maxBytes) throw new IOException("File too large");
                    buffer[buffered++] = (byte) ((quad[0] << 2) | (quad[1] >> 4));
                    buffer[buffered++] = (byte) (((quad[1] & 0x0F) << 4) | (quad[2] >> 2));
                    total += 2;
                } else {
                    throw new IOException("Invalid base64 padding");
                }
                if (buffered > 0) out.write(buffer, 0, buffered);
                return total;
            }
            int d = decodeChar(c);
            if (d < 0) {
                if (c == '\r' || c == '\n' || c == ' ' || c == '\t') continue;
                throw new IOException("Invalid base64 character");
            }
            quad[pos++] = d;
            if (pos == 4) {
                if (total + 3 > maxBytes) throw new IOException("File too large");
                buffer[buffered++] = (byte) ((quad[0] << 2) | (quad[1] >> 4));
                buffer[buffered++] = (byte) (((quad[1] & 0x0F) << 4) | (quad[2] >> 2));
                buffer[buffered++] = (byte) (((quad[2] & 0x03) << 6) | quad[3]);
                total += 3;
                if (buffered > buffer.length - 3) {
                    out.write(buffer, 0, buffered);
                    buffered = 0;
                }
                pos = 0;
            }
        }
        if (pos != 0) throw new IOException("Truncated base64 data");
        if (buffered > 0) out.write(buffer, 0, buffered);
        return total;
    }

    private static int decodeChar(char c) {
        if (c >= 'A' && c <= 'Z') return c - 'A';
        if (c >= 'a' && c <= 'z') return c - 'a' + 26;
        if (c >= '0' && c <= '9') return c - '0' + 52;
        if (c == '+') return 62;
        if (c == '/') return 63;
        return -1;
    }
}