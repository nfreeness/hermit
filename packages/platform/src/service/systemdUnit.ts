/**
 * systemd user unit for the Hermit server.
 *
 * `Restart=on-failure` restarts crashes but not exit 0 (explicit stop or
 * managed busy skip), while `RestartPreventExitStatus=75` prevents a restart
 * loop when an unsupervised invocation finds a live instance. Unit-level
 * `StartLimitIntervalSec` / `StartLimitBurst` (300s / 5 starts) make repeated
 * crashes stop retrying instead of looping forever.
 */

export interface SystemdUnitInput {
  description?: string;
  unitName?: string;
  nodePath: string;
  entryPath: string;
  workingDirectory: string;
  env?: Record<string, string>;
  startLimitIntervalSec?: number;
  startLimitBurst?: number;
  restartSec?: number;
  timeoutStopSec?: number;
  restartPreventExitStatus?: number;
}

function escapeSystemdSpecifiers(value: string): string {
  return value.replace(/%/g, '%%');
}

function quoteSystemdArg(value: string): string {
  const escaped = escapeSystemdSpecifiers(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '$$$$');
  return /[\s"\\$]/.test(value) ? `"${escaped}"` : escaped;
}

/** Escape a systemd `Environment=` value (double-quoted form). */
export function escapeSystemdEnvValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('systemd environment values cannot contain newlines or NUL');
  }
  return escapeSystemdSpecifiers(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function systemdEnvironmentLine(key: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`invalid systemd environment key: ${key}`);
  }
  return `Environment="${key}=${escapeSystemdEnvValue(value)}"`;
}

export function buildSystemdUnit(input: SystemdUnitInput): string {
  const envEntries = Object.entries(input.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const description = input.description ?? 'Hermit Server';
  const lines = [
    '[Unit]',
    `Description=${description.replace(/[\r\n]/g, ' ')}`,
    'After=network.target',
    `StartLimitIntervalSec=${input.startLimitIntervalSec ?? 300}`,
    `StartLimitBurst=${input.startLimitBurst ?? 5}`,
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${quoteSystemdArg(input.nodePath)} --import tsx ${quoteSystemdArg(input.entryPath)}`,
    `WorkingDirectory=${quoteSystemdArg(input.workingDirectory)}`,
    ...envEntries.map(([key, value]) => systemdEnvironmentLine(key, value)),
    'Restart=on-failure',
    `RestartSec=${input.restartSec ?? 5}`,
    `RestartPreventExitStatus=${input.restartPreventExitStatus ?? 75}`,
    `TimeoutStopSec=${input.timeoutStopSec ?? 10}`,
    'KillMode=mixed',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}
