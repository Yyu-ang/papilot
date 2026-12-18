// Geometry reports from the PDF reader, for debugging a cropped phone
// reader against its real measurements. Off by default: the app connects a
// reporter only when the server snapshot says PAPILOT_CLIENT_DIAGNOSTICS=1,
// so a normal session sends nothing. The reporter goes through the app's
// API helper, which carries the CSRF token like every other write.
let reporter: ((body: unknown) => Promise<unknown>) | null = null;

export function connectClientDiagnostics(next: ((body: unknown) => Promise<unknown>) | null) {
  reporter = next;
}

export const clientDiagnosticsOn = () => reporter !== null;

export function reportClientDiagnostic(body: unknown) {
  void reporter?.(body).catch(() => {});
}
