import { existsSync } from 'node:fs';
import { CLI_EXIT } from './errors.js';
import type { CliContext, CliOutcome } from './context.js';

export async function runOpen(ctx: CliContext): Promise<CliOutcome> {
  const url = `http://127.0.0.1:${ctx.paths.port}`;
  const tokenFile = ctx.paths.tokenFile;
  const tokenExists = existsSync(tokenFile);
  const lines = [
    `访问地址：${url}`,
    `令牌文件：${tokenFile}`,
    tokenExists
      ? '在浏览器打开上述地址，把令牌文件内容粘贴到令牌输入框；本命令不会读取或打印令牌，也不会自动打开浏览器。'
      : '令牌文件尚未生成；请先运行 hermit start 或 hermit install 后启动服务，本命令不会创建或打印令牌。',
  ];
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data: { url, tokenFile, tokenExists },
  };
}
