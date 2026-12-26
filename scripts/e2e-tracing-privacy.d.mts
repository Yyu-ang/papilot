export const SAFE_SPAWN_FLAG_NAMES: ReadonlySet<string>;
export function safeExecutableName(command: unknown): string;
export function safeSpawnFlags(commandArgs: unknown): string[];
export function spawnSpanMetadata(command: unknown, commandArgs: unknown): { name: string; attrs: { flags: string[] } };
export function safeText(value: unknown, maxLength?: number): string;
export function sanitizeTraceForOutput<T>(value: T, key?: string): T;
export function findSensitiveTraceData(value: unknown): string[];
