import type { CliDescriptor } from './cli-protocol.mjs';

export interface RunClientOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  readStdin?: () => string;
}

export function suggestCommand(token: string, candidates: string[]): string | null;
export function sendSignedRpc(
  descriptor: CliDescriptor,
  payload: { method: string; params: Record<string, unknown>; context: Record<string, unknown> },
  timeoutMs?: number,
): Promise<{ statusCode: number; body: any }>;
export function runClient(argv: string[], options?: RunClientOptions): Promise<number>;
