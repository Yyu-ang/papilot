// Geometry reports from the PDF reader, for debugging a cropped phone
// reader against its real measurements. Off by default: the app connects a
// reporter only when the server snapshot says PAPILOT_CLIENT_DIAGNOSTICS=1,
// so a normal session sends nothing. The reporter goes through the app's
// API helper, which carries the CSRF token like every other write.
let reporter: ((body: unknown) => Promise<unknown>) | null = null;
let build = '';

// The build id comes from the app shell, which is built with the
// virtual:papilot-info plugin. The PDF reader is also bundled into hosts
// without that plugin (the VS Code extension), so it must not import the
// virtual module itself.
export function connectClientDiagnostics(next: ((body: unknown) => Promise<unknown>) | null, buildId = '') {
  reporter = next;
  build = buildId;
}

export const clientDiagnosticsBuild = () => build;

export const clientDiagnosticsOn = () => reporter !== null;

export function reportClientDiagnostic(body: unknown) {
  void reporter?.(body).catch(() => {});
}
