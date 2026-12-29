import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { archiveRootFromCliEntry, defaultCliIO } from './context.js';
import { runCli } from './run.js';

function invokedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const io = {
    ...defaultCliIO(),
    defaultArchiveRoot: () => archiveRootFromCliEntry(import.meta.url),
  };
  runCli(process.argv.slice(2), io).then(
    (code) => {
      process.exit(code);
    },
    () => {
      process.stderr.write('[hermit] 内部错误：命令执行失败\n');
      process.exit(1);
    },
  );
}

export { runCli };
