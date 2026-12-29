/**
 * Windows Task Scheduler XML for a per-user logon task.
 *
 * Policy for console visibility: Task Scheduler's `<Hidden>` element only
 * hides the task from the UI; it does not hide a console window. This
 * definition sets `<Hidden>false</Hidden>` explicitly and accepts that a
 * node.exe task started with InteractiveToken may show a console window until
 * a dedicated windowless launcher is introduced. Do not use `<Hidden>` as a
 * hidden-console mechanism.
 */

export interface TaskSchedulerInput {
  description?: string;
  userId?: string;
  nodePath: string;
  entryPath: string;
  workingDirectory: string;
  restartCount?: number;
}

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function taskSchedulerArguments(input: Pick<TaskSchedulerInput, 'entryPath'>): string {
  return `--import tsx "${input.entryPath}"`;
}

export function buildTaskSchedulerXml(input: TaskSchedulerInput): string {
  const description = input.description ?? 'Hermit Server';
  const userXml = input.userId ? [`      <UserId>${escapeXmlText(input.userId)}</UserId>`] : [];
  const lines = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${escapeXmlText(description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    ...userXml,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    ...userXml,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <!-- Hidden only affects UI visibility; it does not hide a console window. -->',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    `      <Count>${input.restartCount ?? 3}</Count>`,
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXmlText(input.nodePath)}</Command>`,
    `      <Arguments>${escapeXmlText(taskSchedulerArguments(input))}</Arguments>`,
    `      <WorkingDirectory>${escapeXmlText(input.workingDirectory)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ];
  return lines.join('\n');
}

export function parseTaskSchedulerXml(xml: string): {
  command: string | null;
  arguments: string | null;
  workingDirectory: string | null;
  hidden: string | null;
} {
  const decode = (value: string | undefined): string | null =>
    value === undefined
      ? null
      : value
          .replace(/&apos;/g, "'")
          .replace(/&quot;/g, '"')
          .replace(/&gt;/g, '>')
          .replace(/&lt;/g, '<')
          .replace(/&amp;/g, '&');
  const pick = (tag: string): string | null => {
    const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
    return decode(match?.[1]);
  };
  return {
    command: pick('Command'),
    arguments: pick('Arguments'),
    workingDirectory: pick('WorkingDirectory'),
    hidden: pick('Hidden'),
  };
}
