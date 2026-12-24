export const LAUNCHER_COMMANDS: ReadonlySet<string>;
export const CLIENT_NOUNS: ReadonlySet<string>;

export interface CliFlagSpec {
  type: 'boolean' | 'string' | 'integer' | 'number' | 'string[]';
  description: string;
}

export interface CliCommandSpec {
  noun: string;
  verb: string | null;
  method: string;
  paperTool?: string;
  readOnly: boolean;
  paperScoped: boolean;
  positional?: string[];
  summary: string;
  flags: Record<string, CliFlagSpec>;
  inputSchema: Record<string, unknown>;
}

export const CLIENT_COMMANDS: readonly CliCommandSpec[];
export function findCommandSpec(noun: string, verb?: string | null): CliCommandSpec | null;
export function commandsForNoun(noun: string): CliCommandSpec[];
export const SKILL_MD: string;
export const GROUPED_HELP: string;
