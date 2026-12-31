export const CLI_COMMANDS = [
  'install',
  'start',
  'stop',
  'restart',
  'status',
  'logs',
  'open',
  'upgrade',
  'cleanup',
  'service',
  'export-legacy',
] as const;

export type CliCommand = (typeof CLI_COMMANDS)[number] | 'help';

export const LOGS_DEFAULT_LINES = 100;
export const LOGS_MAX_LINES = 2000;

export interface ParsedCliArgs {
  command: CliCommand;
  /** The command token as typed (used for cli_command logs without argv values). */
  rawCommand: string | null;
  positionals: string[];
  home?: string;
  stateDir?: string;
  port?: number;
  json: boolean;
  force: boolean;
  confirm: boolean;
  ifIdle: boolean;
  dryRun: boolean;
  lines: number;
  downgrade: boolean;
  service: boolean;
  help: boolean;
}

export type ParseArgsResult = { ok: true; args: ParsedCliArgs } | { ok: false; message: string };

const BOOLEAN_FLAGS: Record<string, keyof ParsedCliArgs> = {
  '--json': 'json',
  '--force': 'force',
  '--confirm': 'confirm',
  '--if-idle': 'ifIdle',
  '--dry-run': 'dryRun',
  '--downgrade': 'downgrade',
  '--service': 'service',
  '--help': 'help',
  '-h': 'help',
};

function emptyArgs(): ParsedCliArgs {
  return {
    command: 'help',
    rawCommand: null,
    positionals: [],
    json: false,
    force: false,
    confirm: false,
    ifIdle: false,
    dryRun: false,
    lines: LOGS_DEFAULT_LINES,
    downgrade: false,
    service: false,
    help: false,
  };
}

function parseIntInRange(value: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Parse global and command arguments. Errors stay usage-only (option names,
 * never arbitrary values) so a pasted token can never end up in a message.
 */
export function parseCliArgs(argv: string[]): ParseArgsResult {
  const args = emptyArgs();
  let command: string | null = null;
  let portRaw: string | null = null;
  let linesRaw: string | null = null;
  let homeRaw: string | null = null;
  let stateDirRaw: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      for (const rest of argv.slice(index + 1)) {
        if (command === null) command = rest;
        else args.positionals.push(rest);
      }
      break;
    }
    if (token.startsWith('-')) {
      const equals = token.indexOf('=');
      const name = equals >= 0 ? token.slice(0, equals) : token;
      const inlineValue = equals >= 0 ? token.slice(equals + 1) : undefined;
      if (name in BOOLEAN_FLAGS) {
        if (inlineValue !== undefined) {
          return { ok: false, message: `参数不接受值：${name}` };
        }
        (args as unknown as Record<string, unknown>)[BOOLEAN_FLAGS[name]] = true;
        continue;
      }
      if (name === '--home' || name === '--state-dir' || name === '--port' || name === '--lines') {
        let value = inlineValue;
        if (value === undefined) {
          index += 1;
          if (index >= argv.length) return { ok: false, message: `参数缺少值：${name}` };
          value = argv[index];
        }
        if (value.length === 0) return { ok: false, message: `参数缺少值：${name}` };
        if (name === '--home') homeRaw = value;
        else if (name === '--state-dir') stateDirRaw = value;
        else if (name === '--port') portRaw = value;
        else linesRaw = value;
        continue;
      }
      return { ok: false, message: `未知参数：${name}` };
    }
    if (command === null) command = token;
    else args.positionals.push(token);
  }

  if (args.help || command === 'help') {
    return { ok: true, args: { ...args, command: 'help', help: true } };
  }
  if (command === null) {
    return { ok: false, message: '缺少命令（运行 hermit --help 查看用法）' };
  }
  if (!(CLI_COMMANDS as readonly string[]).includes(command)) {
    return { ok: false, message: '未知命令（运行 hermit --help 查看用法）' };
  }
  args.command = command as CliCommand;
  args.rawCommand = command;

  if (homeRaw !== null) args.home = homeRaw;
  if (stateDirRaw !== null) args.stateDir = stateDirRaw;
  if (portRaw !== null) {
    const port = parseIntInRange(portRaw, 1, 65535);
    if (port === null) return { ok: false, message: '--port 必须是 1–65535 的整数' };
    args.port = port;
  }
  if (linesRaw !== null) {
    const lines = parseIntInRange(linesRaw, 1, LOGS_MAX_LINES);
    if (lines === null) return { ok: false, message: `--lines 必须是 1–${LOGS_MAX_LINES} 的整数` };
    args.lines = lines;
  }

  const positionals = args.positionals.length;
  switch (args.command) {
    case 'install':
      if (positionals > 1) return { ok: false, message: '用法：hermit install [archive|dir] [--service]' };
      break;
    case 'upgrade':
      if (positionals !== 1)
        return { ok: false, message: '用法：hermit upgrade <archive|dir> [--if-idle] [--downgrade] [--force]' };
      break;
    case 'service': {
      if (positionals !== 1) return { ok: false, message: '用法：hermit service install|uninstall|status' };
      const sub = args.positionals[0];
      if (sub !== 'install' && sub !== 'uninstall' && sub !== 'status') {
        return { ok: false, message: '用法：hermit service install|uninstall|status' };
      }
      break;
    }
    case 'start':
    case 'stop':
    case 'restart':
    case 'status':
    case 'logs':
    case 'open':
    case 'cleanup':
    case 'export-legacy':
      if (positionals !== 0) return { ok: false, message: `${args.command} 不接受位置参数` };
      break;
    default:
      break;
  }
  return { ok: true, args };
}

export const CLI_USAGE = `[hermit] 用法：hermit <command> [options]

命令：
  install [archive|dir]        安装便携运行时到数据目录（不默认启动/注册服务）
  start                        启动本地服务（已运行则附着）
  stop [--force|--confirm]     停止本地服务（忙时非交互拒绝并列出计数）
  restart                      停止后重新启动
  status [--json]              查看运行状态、运行时与升级摘要
  logs [--lines N]             查看本地日志尾部（自动脱敏）
  open                         打印本机访问 URL 与令牌文件位置
  upgrade <archive|dir>        切换运行时（空闲直接切换；失败回滚）
  service install|uninstall|status   系统服务托管（登录自启 + 崩溃重启；默认不开启）
  cleanup [--dry-run]          清理不再使用的旧运行时（保留当前/待切换/最近使用与活进程引用）
  export-legacy [--state-dir <STATE_DIR>]  导出当前代际回旧布局并写 rolled_back（不自动切开关）

选项：
  --home <dir>                 数据目录（默认 ~/.hermit-ai）
  --state-dir <dir>            export-legacy 的状态目录（优先于 --home）
  --port <port>                本地端口（默认 8787）
  --json                       输出机器可读 JSON
  --force / --confirm          确认忙碌停止、降级或未知版本切换
  --if-idle                    服务忙碌时跳过升级并成功退出
  --downgrade                  显式允许降级到较旧版本
  --lines <N>                  logs 行数（默认 100，最大 2000）
  --dry-run                    只预览清理范围，不修改磁盘
  --service                    安装运行时后同时开启系统服务托管
  -h, --help                   显示帮助

退出码：0 成功；1 一般失败/忙拒绝；2 回滚失败需人工；64 用法错误；65 不支持`;
