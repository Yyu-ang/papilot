export const CLI_PROTOCOL_VERSION: 1;
export const CLI_DESCRIPTOR_FILE: string;
export const CLI_RPC_PATH: string;
export const CLI_MAX_BODY_BYTES: number;
export const CLI_MAX_SKEW_MS: number;

export const CLI_EXIT: Readonly<{
  OK: 0;
  RUNTIME: 1;
  USAGE: 2;
  UNREACHABLE: 3;
  CONFLICT: 4;
}>;

export interface CliDescriptor {
  protocolVersion: 1;
  instanceId: string;
  runtimeKind: 'desktop' | 'server';
  pid: number;
  port: number;
  secret: string;
  startedAt: string;
}

export function sha256Hex(data: Buffer | Uint8Array | string): string;
export function timingSafeHexEqual(a: string, b: string): boolean;

export function signCliRequest(params: {
  secret: string;
  instanceId: string;
  method?: string;
  rpcPath?: string;
  bodyBytes: Buffer | Uint8Array;
  timestamp?: number;
  nonce?: string;
}): Record<string, string>;

export function verifyCliRequest(params: {
  secret: string;
  instanceId: string;
  headers: Record<string, string | string[] | undefined>;
  method: string;
  rpcPath: string;
  bodyBytes: Buffer | Uint8Array;
  seenNonces?: Map<string, number>;
  now?: number;
}): { ok: true; nonce: string } | { ok: false; error: string };

export function signCliResponse(params: {
  secret: string;
  instanceId: string;
  statusCode: number;
  bodyBytes: Buffer | Uint8Array;
  requestNonce: string;
  responseNonce?: string;
}): Record<string, string>;

export function verifyCliResponse(params: {
  secret: string;
  instanceId: string;
  statusCode: number;
  headers: Headers | Record<string, string | string[] | undefined>;
  bodyBytes: Buffer | Uint8Array;
  requestNonce: string;
}): { ok: true } | { ok: false; error: string };

export function writeCliDescriptor(dataDir: string, descriptor: CliDescriptor): string;
export function removeCliDescriptor(dataDir: string, instanceId: string): void;
export function readCliDescriptor(dataDir: string):
  | { ok: true; file: string; dataDir: string; descriptor: CliDescriptor }
  | { ok: false; reason: 'missing' | 'unreadable' | 'insecure' | 'invalid'; file: string; error?: string };

export function candidateDataDirs(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string): string[];
