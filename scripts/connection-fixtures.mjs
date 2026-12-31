export const disabledLan = {
  enabled: false, listening: false, port: 7275, addresses: [], devices: [],
  pairingCode: null, pairingCodeExpiresAt: null, error: null,
};

export const demoMcpSettings = {
  localEnabled: true,
  remoteEnabled: true,
  projects: [],
  workspaceRootIds: [],
  workspaceAllPapers: true,
  workspaceRootsError: null,
  localEndpoint: 'http://127.0.0.1:7274/mcp',
  localMcpPort: 7274,
  configuredLocalMcpPort: 7274,
  localMcpPortConflict: null,
  edge: {
    origin: 'https://edge.example.com',
    deviceId: 'dev_demo',
    workstationId: 'ws_demo',
    enrolled: true,
    linkConnected: true,
    linkError: null,
  },
  staticBearer: { configured: false, createdAt: null, expiresAt: null, source: null },
  endpoints: ['http://127.0.0.1:7274/mcp', 'https://edge.example.com/mcp'],
};

export const demoLan = {
  enabled: true,
  listening: true,
  port: 7275,
  addresses: ['http://192.0.2.20:7275', 'http://198.51.100.20:7275'],
  pairingCode: '123456',
  pairingCodeExpiresAt: new Date(Date.now() + 600000).toISOString(),
  devices: [{ id: 'dev_lan_demo', name: 'iPhone', createdAt: '2026-12-11T10:00:00.000Z', lastSeenAt: '2026-12-11T10:00:00.000Z' }],
  error: null,
};
