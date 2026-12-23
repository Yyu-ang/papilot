// Options for serving an immutable on-disk PDF file with `reply.sendFile`.
// The routes set their own Cache-Control, so keep sendFile from overriding
// it, while enabling HTTP Range (206 + Content-Range) and a versioned ETag
// so PDF.js can range-read the file instead of downloading it whole.
export const PDF_SEND_OPTIONS = { cacheControl: false, acceptRanges: true, etag: true };
