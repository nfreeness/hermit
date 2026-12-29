/**
 * launchd LaunchAgent definition for the Hermit server.
 *
 * `KeepAlive` is `SuccessfulExit=false`: an explicit stop / clean exit (0) does
 * not restart, while a crash or exit 1 restarts. `ThrottleInterval` bounds the
 * respawn rate at 10s; stdout/stderr go to the per-home logs directory.
 */

export interface LaunchAgentInput {
  label: string;
  nodePath: string;
  entryPath: string;
  workingDirectory: string;
  logsDir: string;
  env?: Record<string, string>;
  throttleIntervalSeconds?: number;
}

export function escapePlistXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

export function launchAgentProgramArguments(input: Pick<LaunchAgentInput, 'nodePath' | 'entryPath'>): string[] {
  return [input.nodePath, '--import', 'tsx', input.entryPath];
}

export function buildLaunchAgentPlist(input: LaunchAgentInput): string {
  const args = launchAgentProgramArguments(input);
  const envEntries = Object.entries(input.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const envXml =
    envEntries.length === 0
      ? ''
      : [
          '\t\t<key>EnvironmentVariables</key>',
          '\t\t<dict>',
          ...envEntries.flatMap(([key, value]) => [
            `\t\t\t<key>${escapePlistXml(key)}</key>`,
            `\t\t\t<string>${escapePlistXml(value)}</string>`,
          ]),
          '\t\t</dict>',
        ].join('\n');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${escapePlistXml(input.label)}</string>`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args.map((arg) => `\t\t<string>${escapePlistXml(arg)}</string>`),
    '\t</array>',
    '\t<key>WorkingDirectory</key>',
    `\t<string>${escapePlistXml(input.workingDirectory)}</string>`,
    ...(envXml ? [envXml] : []),
    '\t<key>RunAtLoad</key>',
    '\t<true/>',
    '\t<key>KeepAlive</key>',
    '\t<dict>',
    '\t\t<key>SuccessfulExit</key>',
    '\t\t<false/>',
    '\t</dict>',
    '\t<key>ThrottleInterval</key>',
    `\t<integer>${input.throttleIntervalSeconds ?? 10}</integer>`,
    '\t<key>ProcessType</key>',
    '\t<string>Background</string>',
    '\t<key>StandardOutPath</key>',
    `\t<string>${escapePlistXml(`${input.logsDir}/service.out.log`)}</string>`,
    '\t<key>StandardErrorPath</key>',
    `\t<string>${escapePlistXml(`${input.logsDir}/service.err.log`)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

export interface ParsedLaunchAgentPlist {
  label: string | null;
  programArguments: string[];
  environment: Record<string, string>;
}

/** Small parser helper for tests/diagnostics; not a general plist parser. */
export function parseLaunchAgentPlist(xml: string): ParsedLaunchAgentPlist {
  const labelMatch = /<key>Label<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(xml);
  const argsBlock = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  const programArguments = argsBlock
    ? [...argsBlock[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => unescapeXml(match[1]!))
    : [];
  const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml);
  const environment: Record<string, string> = {};
  if (envBlock) {
    const pairRe = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g;
    for (const match of envBlock[1]!.matchAll(pairRe)) {
      environment[unescapeXml(match[1]!)] = unescapeXml(match[2]!);
    }
  }
  return {
    label: labelMatch ? unescapeXml(labelMatch[1]!) : null,
    programArguments,
    environment,
  };
}
