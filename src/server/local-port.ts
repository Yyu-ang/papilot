// Binding the local HTTP listener (the workspace UI, the Local MCP endpoint at
// /mcp and the LAN proxy's upstream) is separate from the LAN proxy port
// (lan.json, default 7275) and the ephemeral loopback CLI RPC listener
// (cli.json). A desktop launch must never displace the owner of its configured
// port or rewrite the saved preference when that port is occupied.

export interface LocalPortConflict {
  configuredPort: number;
  boundPort: number;
  reason: 'in-use';
}

export interface LocalPortBinding {
  url: string;
  configuredPort: number | null;
  conflict: LocalPortConflict | null;
}

const validPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;

export async function bindLocalPort(options: {
  requestedPort: number;
  configuredPort: number | null;
  desktop: boolean;
  listen: (port: number) => Promise<string>;
}): Promise<LocalPortBinding> {
  const configured = validPort(options.configuredPort) ? options.configuredPort : null;
  let occupied = false;
  let url: string;
  try {
    url = await options.listen(options.requestedPort);
  } catch (error) {
    if (!options.desktop || !validPort(options.requestedPort) || (error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
    occupied = true;
    url = await options.listen(0);
  }
  const boundPort = Number(new URL(url).port);
  return {
    url,
    configuredPort: configured,
    conflict: configured !== null && (occupied || boundPort !== configured)
      ? { configuredPort: configured, boundPort, reason: 'in-use' }
      : null,
  };
}
