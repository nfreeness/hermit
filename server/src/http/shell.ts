import { spawn } from 'node:child_process';
import path from 'node:path';
import { childProcessEnv } from '../process/host-env.js';

/**
 * Extensions the OS treats as code or an installer. Opening one does not show
 * a document: it launches a program, runs a script or starts an installer. A
 * link in prose comes from model output, which can carry text from a
 * repository or a fetched page, so a click must not execute it.
 */
const EXECUTABLE_EXTENSIONS = new Set([
  // macOS: double-click runs a script/app, mounts an image or installs a pkg.
  'command',
  'tool',
  'terminal',
  'pkg',
  'mpkg',
  'dmg',
  'scpt',
  'action',
  'workflow',
  'app',
  'jar',
  'jnlp',
  // Windows: executables, installers and script hosts.
  'exe',
  'com',
  'bat',
  'cmd',
  'msi',
  'msp',
  'scr',
  'cpl',
  'hta',
  'lnk',
  'reg',
  'ps1',
  'vbs',
  'vbe',
  'jse',
  'wsf',
  'wsh',
  // Linux desktop entries and self-contained executables.
  'desktop',
  'appimage',
  'run',
]);

/**
 * Extensions whose default association executes the file on that platform but
 * stays a document elsewhere. `.js` is a source file on macOS/Linux while
 * Windows Script Host runs it; `.py` and `.pyw` run through Python Launcher
 * on macOS/Windows; Office add-ins load code.
 */
const PLATFORM_EXECUTABLE_EXTENSIONS: Record<string, Set<string>> = {
  win32: new Set([
    'js',
    'py',
    'pyw',
    'application',
    'xll',
    'pif',
    'scf',
    'wsc',
    'sct',
    'inf',
    'gadget',
    'search-ms',
    'library-ms',
  ]),
  darwin: new Set(['py', 'pyw']),
  linux: new Set(),
};

/** Directories that are applications when opened, not folders to browse. */
const BUNDLE_EXTENSIONS = new Set(['app', 'appex', 'bundle', 'framework', 'plugin', 'kext', 'systemextension']);

/**
 * Whether opening this path would launch code instead of showing a file.
 * A directory opens in the file manager unless it is an application bundle; a
 * regular file is revealed when its extension is executable or it carries an
 * execute bit (a script an association may run).
 */
export function shouldRevealInsteadOfOpen(
  target: string,
  stat: { isDirectory(): boolean; mode: number },
  platform: NodeJS.Platform = process.platform,
): boolean {
  const ext = path.extname(target).toLowerCase().slice(1);
  if (BUNDLE_EXTENSIONS.has(ext)) return true;
  if (stat.isDirectory()) return false;
  if (EXECUTABLE_EXTENSIONS.has(ext)) return true;
  if (PLATFORM_EXECUTABLE_EXTENSIONS[platform]?.has(ext)) return true;
  return (stat.mode & 0o111) !== 0;
}

/**
 * Extensions whose default handler is a browser engine. Opening one is not
 * just displaying bytes: HTML and SVG can carry script, and a `file://` page
 * runs with access to local resources. The renderer asks before handing one to
 * the system; the open route only takes that second call with `confirmed`.
 */
const WEB_DOCUMENT_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'xht', 'svg', 'svgz', 'shtml', 'mhtml', 'mht']);

/** Whether this path should be opened only after the reader confirms. */
export function needsOpenConfirmation(target: string): boolean {
  return WEB_DOCUMENT_EXTENSIONS.has(path.extname(target).toLowerCase().slice(1));
}

function spawnDetached(command: string, args: string[], windowsVerbatimArguments = false): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments,
      env: childProcessEnv(),
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** One host command: the executable and the arguments it receives. */
interface SystemCommand {
  command: string;
  args: string[];
  /**
   * Windows only: the argument already carries the quotes Explorer's own
   * command-line parser expects. Letting Node quote it would put the
   * `/select,` switch inside the quotes, where Explorer does not recognise it.
   */
  windowsVerbatimArguments?: boolean;
}

/** The command that opens a path in its default application, per platform. */
export function openCommandFor(platform: NodeJS.Platform, target: string): SystemCommand {
  return platform === 'darwin'
    ? { command: 'open', args: [target] }
    : platform === 'win32'
      ? // explorer.exe exits with 1 even on success and routes a file to its
        // associated application, so it covers directories too.
        { command: 'explorer.exe', args: [target] }
      : { command: 'xdg-open', args: [target] };
}

/**
 * Open a path on the machine running Hermit with its default application. A
 * directory opens in the file manager; a file opens in whatever the OS has
 * associated with it. Hermit executes on the server host, so this opens on the
 * same host that owns the project's files (and the terminal).
 *
 * The promise settles once the opener has spawned: `open`/`xdg-open`/`explorer`
 * detach and report their own failures later, so a missing association cannot
 * be surfaced here. A missing opener (ENOENT) is the one failure we can report.
 */
export function openPathInSystem(target: string): Promise<void> {
  const command = openCommandFor(process.platform, target);
  return spawnDetached(command.command, command.args, command.windowsVerbatimArguments);
}

/** The command that reveals a path in the file manager, per platform. */
export function revealCommandFor(platform: NodeJS.Platform, target: string): SystemCommand {
  return platform === 'darwin'
    ? { command: 'open', args: ['-R', target] }
    : platform === 'win32'
      ? // Explorer parses its own command line: the switch must sit outside the
        // quotes and touch them directly, unlike Node's whole-argument quoting.
        { command: 'explorer.exe', args: [`/select,"${target}"`], windowsVerbatimArguments: true }
      : // Linux has no select-one-file verb for xdg-open, so its parent opens.
        { command: 'xdg-open', args: [path.dirname(target)] };
}

/**
 * Show a path in the file manager without launching it. Linux has no
 * select-one-file verb for `xdg-open`, so its parent directory opens instead.
 */
export function revealPathInSystem(target: string): Promise<void> {
  const command = revealCommandFor(process.platform, target);
  return spawnDetached(command.command, command.args, command.windowsVerbatimArguments);
}
