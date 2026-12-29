import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { CLI_EXIT } from './errors.js';
import type { CliContext, CliOutcome } from './context.js';

const MAX_TAIL_BYTES = 512 * 1024;

/** Remove credentials from log lines before they reach stdout. */
export function redactLogLine(line: string, token: string | null): string {
  let result = line;
  if (token && token.length >= 4) {
    result = result.split(token).join('[REDACTED]');
  }
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  result = result.replace(
    /([?&](?:token|access_token|api_key|apikey|key|ticket|auth|secret|password|passwd|code)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]',
  );
  result = result.replace(
    /("(?:token|authorization|api_key|apiKey|access_token|secret|password|ticket|auth)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    '$1"[REDACTED]"',
  );
  result = result.replace(
    /\b(x-hermit-token|authorization)(\s*[:=]\s*)(?!Bearer\s*\[REDACTED\])[^\s"',}]+/gi,
    '$1$2[REDACTED]',
  );
  return result;
}

function readTailLines(file: string, lineCount: number): string[] {
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return [];
  }
  const bytes = Math.min(size, Math.max(64 * 1024, lineCount * 1024), MAX_TAIL_BYTES);
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytes);
    const start = Math.max(0, size - bytes);
    const read = readSync(fd, buffer, 0, bytes, start);
    let text = buffer.toString('utf8', 0, read);
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
    }
    const lines = text.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-lineCount);
  } finally {
    closeSync(fd);
  }
}

export async function runLogs(ctx: CliContext): Promise<CliOutcome> {
  let token: string | null = null;
  try {
    const raw = readFileSync(ctx.paths.tokenFile, 'utf8').trim();
    token = raw.length > 0 ? raw : null;
  } catch {
    token = null;
  }
  const files = [
    { name: 'server.log', file: ctx.paths.logFile },
    { name: 'desktop.log', file: ctx.paths.desktopLogFile },
  ];
  const entries = files.map(({ name, file }) => {
    const exists = existsSync(file);
    const lines = exists ? readTailLines(file, ctx.args.lines).map((line) => redactLogLine(line, token)) : [];
    return { name, file, exists, lines };
  });
  if (ctx.args.json) {
    return {
      ok: true,
      exitCode: CLI_EXIT.OK,
      data: { lines: ctx.args.lines, files: entries },
    };
  }
  const rawLines: string[] = [];
  let found = 0;
  for (const entry of entries) {
    if (!entry.exists) {
      rawLines.push(`[hermit] 日志文件不存在：${entry.file}`);
      continue;
    }
    found += 1;
    rawLines.push(`[hermit] ${entry.name}（最近 ${entry.lines.length} 行）：${entry.file}`);
    rawLines.push(...entry.lines);
  }
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    rawLines: rawLines.length > 0 ? rawLines : ['[hermit] 暂无日志'],
    data: { lines: ctx.args.lines, files: entries, found },
  };
}
