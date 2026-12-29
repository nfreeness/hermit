export function isClaudeWindowsBinary(file: string): boolean;
export function listWindowsSignableFiles(stageRoot: string): {
  signable: string[];
  skippedClaude: string[];
};
export function windowsSigntoolArgs(options: {
  file: string;
  cert: string;
  password?: string;
  timestampUrl?: string;
}): string[];
export function signWindowsStage(options: {
  stageRoot: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  spawn?: typeof import('node:child_process').spawnSync;
}): {
  enabled: boolean;
  signed: string[];
  skippedClaude: string[];
};
