/**
 * Optional Windows Authenticode hook for portable runtime builds.
 *
 * With `HERMIT_WIN_SIGN_CERT` set to a 40-char certificate SHA-1 thumbprint or
 * a certificate file path, signtool signs staged `.exe`/`.dll` files before
 * archiving. Claude Code ships exactly as Anthropic signed it, so
 * `claude-agent-sdk-win32-<arch>/claude.exe` is never re-signed. Without the env
 * variable the build stays unsigned (documented SmartScreen impact).
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const WINDOWS_BINARY_EXTENSIONS = new Set(['.exe', '.dll']);

export function isClaudeWindowsBinary(file) {
  const normalized = file.replaceAll('\\', '/');
  return /(?:^|\/)claude-agent-sdk-win32-[^/]+\/claude\.exe$/i.test(normalized);
}

export function listWindowsSignableFiles(stageRoot) {
  const signable = [];
  const skippedClaude = [];
  const visit = (relativeDir) => {
    const dir = relativeDir ? path.join(stageRoot, relativeDir) : stageRoot;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        visit(relative);
        continue;
      }
      if (!entry.isFile() || !WINDOWS_BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      if (isClaudeWindowsBinary(relative)) skippedClaude.push(relative);
      else signable.push(relative);
    }
  };
  visit('');
  signable.sort();
  skippedClaude.sort();
  return { signable, skippedClaude };
}

export function windowsSigntoolArgs({ file, cert, password, timestampUrl = 'http://timestamp.digicert.com' }) {
  const args = ['sign', '/fd', 'sha256', '/tr', timestampUrl, '/td', 'sha256'];
  if (/^[0-9a-f]{40}$/i.test(cert)) {
    args.push('/sha1', cert);
  } else {
    args.push('/f', cert);
  }
  if (password) args.push('/p', password);
  args.push(file);
  return args;
}

/**
 * Sign staged Windows binaries when `HERMIT_WIN_SIGN_CERT` is set.
 * Returns `{ enabled, signed, skippedClaude }`; signatures are checked by
 * signtool's exit status. Never logs the certificate password.
 */
export function signWindowsStage({ stageRoot, env = process.env, log = console.log, spawn = spawnSync }) {
  const cert = env.HERMIT_WIN_SIGN_CERT?.trim();
  if (!cert) return { enabled: false, signed: [], skippedClaude: [] };
  const { signable, skippedClaude } = listWindowsSignableFiles(stageRoot);
  const signtool = env.SIGNTOOL_PATH?.trim() || 'signtool.exe';
  const password = env.HERMIT_WIN_SIGN_PASSWORD || undefined;
  const signed = [];
  for (const relative of signable) {
    const file = path.join(stageRoot, relative);
    const result = spawn(signtool, windowsSigntoolArgs({ file, cert, password }), {
      stdio: 'inherit',
      env,
    });
    if (result.error) throw new Error(`signtool 无法执行：${result.error.message}`);
    if (result.status !== 0) throw new Error(`signtool 签名失败（${result.status ?? result.signal}）：${relative}`);
    signed.push(relative);
    log(`[runtime:package] 已签名 ${relative}`);
  }
  if (skippedClaude.length > 0) {
    log(`[runtime:package] 跳过 Claude 原始签名（${skippedClaude.length} 个文件）`);
  }
  return { enabled: true, signed, skippedClaude };
}
