#!/usr/bin/env node
/**
 * Hermit 工作流门禁。
 *
 * 两种宿主，判断逻辑相同，只是输入/输出协议不同：
 *
 * - `--host claude`（默认）：Claude Code hook。Stop 检查本轮验证；
 *   PreToolUse(Bash) 检查提交。
 * - `--host generic`：中立事件协议，任何 agent 的适配器都可以直接调用。
 *   stdin 示例：
 *     {"event":"turn_end","cwd":"/repo",
 *      "edits":[{"path":"tests/x.test.ts"}],
 *      "commands":[{"command":"pnpm test:unit","ok":true}]}
 *     {"event":"before_command","cwd":"/repo","command":"git commit -m \"...\""}
 *   输出：{"action":"none"|"warn"|"block","message":"..."}。
 *   `turn_end` 也可以只给 `transcript_path`，复用 Claude Code 的 transcript 解析。
 *
 * Stop 规则：本轮改过代码，但之后没有成功的 typecheck/test/build，阻止结束；
 *   改过代码还必须有成功的 `pnpm check`（Biome 格式与 lint，build/tsc 不覆盖）。
 *   验证基础设施（测试、CI、门禁脚本、package.json）另有一条规则：默认
 *   observe 只提醒，不阻断；HERMIT_INFRA_GATE=off|observe|enforce 切换。
 * PreToolUse(Bash)：git commit 必须符合 `type(scope): 描述`，且不能提交密钥类文件。
 *
 * 设计原则：只拦机械可判定的部分；UI 是否实际操作仍由 docs/VERIFY.md 的流程约束。
 * 任何自身异常都放行（fail-open），不能把用户的会话卡死。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isVerificationInfra } from './verification-infra.mjs';

const INFRA_MODES = new Set(['off', 'observe', 'enforce']);
const HOSTS = new Set(['claude', 'generic']);

main();

function main() {
  const input = readStdinJson();
  if (!input) return;
  const host = resolveHost(input);
  try {
    if (host === 'generic') runGeneric(input);
    else runClaude(input);
  } catch (error) {
    // fail-open
    if (process.env.HERMIT_GATE_DEBUG === '1') console.error(error);
    if (host === 'generic') writeJson({ action: 'none' });
  }
  process.exit(0);
}

function resolveHost(input) {
  const index = process.argv.indexOf('--host');
  const value = index >= 0 ? process.argv[index + 1] : '';
  if (HOSTS.has(value)) return value;
  // 没显式指定时按输入形状判断，方便手动调用。
  return input.hook_event_name ? 'claude' : 'generic';
}

// ---------- Claude Code 适配 ----------

function runClaude(input) {
  const event = input.hook_event_name;
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();

  if (event === 'PreToolUse' && input.tool_name === 'Bash') {
    const command = String(input.tool_input?.command || '');
    const denial = checkMainPush(command, cwd) || checkCommit(command, cwd);
    if (denial) deny(denial);
    return;
  }

  if (event === 'Stop') {
    if (input.stop_hook_active) return;
    const result = analyzeTurn(input.transcript_path, cwd);
    if (result?.block) {
      writeJson({ decision: 'block', reason: result.block });
    } else if (result?.warning) {
      writeJson({ systemMessage: result.warning });
    }
  }
}

// ---------- 中立事件适配 ----------

function runGeneric(input) {
  const event = String(input.event || '');
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();

  if (event === 'before_command') {
    const command = String(input.command || '');
    const denial = checkMainPush(command, cwd) || checkCommit(command, cwd);
    writeJson(denial ? { action: 'block', message: denial } : { action: 'none' });
    return;
  }

  if (event === 'turn_end') {
    const result = input.transcript_path
      ? analyzeTurn(String(input.transcript_path), cwd)
      : analyzeChanges({ ...normalizeGeneric(input), cwd });
    if (result?.block) writeJson({ action: 'block', message: result.block });
    else if (result?.warning) writeJson({ action: 'warn', message: result.warning });
    else writeJson({ action: 'none' });
    return;
  }

  writeJson({ action: 'none' });
}

/**
 * 把其他 agent 的事件归一成和 transcript 解析相同的形状。
 * 事件是事后汇总，没有跨数组的原始顺序：这里约定 commands 都发生在 edits
 * 之后。`commands[].ok` 必须显式为 true 才算验证成功；省略、字符串命令或
 * false 都按未验证处理，避免“命令跑过但结果未知”被当成通过。
 */
function normalizeGeneric(input) {
  const edits = Array.isArray(input.edits) ? input.edits : [];
  const commands = Array.isArray(input.commands) ? input.commands : [];
  const normalizedEdits = edits
    .map((edit, index) => ({
      index,
      path: typeof edit === 'string' ? edit : String(edit?.path || ''),
    }))
    .filter((edit) => edit.path);
  return {
    edits: normalizedEdits,
    commands: commands
      .map((command, index) => ({
        index: normalizedEdits.length + index,
        id: `generic-${index}`,
        command: typeof command === 'string' ? command : String(command?.command || ''),
        ok: typeof command === 'string' ? false : command?.ok === true,
      }))
      .filter((command) => command.command),
  };
}

// ---------- Stop: 验证门禁 ----------

function analyzeTurn(transcriptPath, cwd) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const entries = readTranscript(transcriptPath);
  if (!entries.length) return null;

  // 只检查最后一条真实用户消息之后的工具调用。
  let turnStart = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (isRealUser(entries[i])) {
      turnStart = i;
      break;
    }
  }

  const edits = [];
  const commands = [];
  const results = new Map();

  for (let i = turnStart; i < entries.length; i += 1) {
    const content = entries[i]?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_use') {
        const name = block.name;
        if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') {
          const p = block.input?.file_path || block.input?.notebook_path;
          if (p) edits.push({ index: i, path: String(p) });
        } else if (name === 'Bash') {
          commands.push({ index: i, id: block.id, command: String(block.input?.command || ''), ok: false });
        }
      } else if (block.type === 'tool_result' && block.tool_use_id) {
        results.set(block.tool_use_id, block);
      }
    }
  }

  // tool_result 可能出现在 tool_use 之后，统一在收集完之后判定。没有结果
  // （命令被中断、权限拒绝、半行被跳过）不能算成功，否则门禁会放过未验证
  // 的改动；只有明确拿到非 error 的结果才算验证过。
  for (const command of commands) {
    const result = results.get(command.id);
    command.ok = Boolean(result) && result.is_error !== true;
  }

  return analyzeChanges({ edits, commands, cwd });
}

function analyzeChanges({ edits, commands, cwd }) {
  // 验证基础设施的改动单独处理：它能让门禁本身变绿，不能只看代码包。
  const infra = checkVerificationInfra(
    edits.filter((edit) => isVerificationInfra(edit.path)),
    commands,
    cwd,
  );

  const codeEdits = edits.filter((e) => isCode(e.path) && !isIgnored(e.path, cwd));
  const packages = new Set(codeEdits.map((e) => pkgOf(e.path)).filter(Boolean));
  const missing = [];

  for (const pkg of packages) {
    const lastEdit = Math.max(...codeEdits.filter((e) => pkgOf(e.path) === pkg).map((e) => e.index));
    const lastVerify = Math.max(
      -1,
      ...commands.filter((command) => covers(command.command, pkg)).map((command) => (command.ok ? command.index : -1)),
    );
    if (lastVerify < lastEdit) missing.push(pkg);
  }

  // CSS 不能只靠 tsc 验证。
  const cssEdits = codeEdits.filter((e) => /\.(css|scss|sass|less)$/i.test(e.path));
  if (cssEdits.length) {
    const lastCssEdit = Math.max(...cssEdits.map((e) => e.index));
    const lastCssVerify = Math.max(
      -1,
      ...commands
        .filter((command) => isCssVerification(command.command))
        .map((command) => (command.ok ? command.index : -1)),
    );
    if (lastCssVerify < lastCssEdit && !missing.includes('web')) missing.push('web-css');
  }

  // 格式与 lint 不在 typecheck 或 web build 里（web build 不调用 Biome）；
  // 改过代码（样式表除外，Biome 不检查 CSS）就要在最后一次改动之后跑过
  // 一次成功的 `pnpm check`。
  const lintEdits = codeEdits.filter((edit) => !/\.(css|scss|sass|less)$/i.test(edit.path));
  let checkMissing = false;
  if (lintEdits.length) {
    const lastCodeEdit = Math.max(...lintEdits.map((edit) => edit.index));
    const lastCheck = Math.max(
      -1,
      ...commands
        .filter((command) => command.ok && isCheckVerification(command.command))
        .map((command) => command.index),
    );
    checkMissing = lastCheck < lastCodeEdit;
  }

  // 性能门禁不放进 pnpm verify（太重），但改了运行时敏感路径时提醒在干净
  // 提交上跑一遍；只提醒，不阻断。
  const perfEdits = codeEdits.filter((edit) => isPerfSensitive(edit.path));
  let perfWarning = null;
  if (perfEdits.length) {
    const lastPerfEdit = Math.max(...perfEdits.map((edit) => edit.index));
    const lastPerfVerify = Math.max(
      -1,
      ...commands
        .filter((command) => command.ok && isPerfVerification(command.command))
        .map((command) => command.index),
    );
    if (lastPerfVerify < lastPerfEdit) {
      perfWarning =
        '[perf-gate] 本轮修改了 web、server、协议或桌面壳代码，尚未看到成功的性能门禁命令。' +
        '性能门禁不在 PR/合并 CI 上跑；按改动范围运行 `pnpm perf:gate` 或对应 `pnpm perf:*`，否则由每日 nightly perf-gate 兜底。';
    }
  }

  const reasons = [];
  if (missing.length) {
    const labels = [...new Set(missing.map(pkgLabel))];
    const commandsToRun = [...new Set(missing.map(cmdForPkg))];
    reasons.push(
      [
        `改动后未验证：本轮修改了 ${labels.join('、')}，但之后没有成功的验证命令。`,
        `先运行 ${commandsToRun.join(' 或 ')}，再结束。`,
        '或直接跑 `pnpm verify`（格式、类型、单测、server 测试与 web 构建）。',
        'UI 改动还需要重启 dev 并实际操作，不能只看 typecheck。',
      ].join(''),
    );
  }
  if (checkMissing) {
    reasons.push(
      '改动代码后没有运行 `pnpm check`（Biome 格式与 lint；`pnpm -C web build` 不含它）。先运行 `pnpm check`，再结束。',
    );
  }
  if (infra?.block) reasons.push(infra.block);

  if (reasons.length) {
    return { block: [...reasons, infra?.warning, perfWarning].filter(Boolean).join('') };
  }
  const warnings = [infra?.warning, perfWarning].filter(Boolean);
  if (warnings.length) return { warning: warnings.join(' ') };
  return null;
}

// ---------- 验证基础设施 ----------

/**
 * 改到测试、CI、门禁脚本或 npm scripts 时，最省力的“修绿”方式往往是放宽
 * 检查本身。默认 observe：只提醒，不阻断；enforce 时要求改动之后真的跑过
 * 测试（typecheck / build 不能替代测试）。
 */
function checkVerificationInfra(infraEdits, commands, cwd) {
  if (infraEdits.length === 0) return null;
  const mode = String(process.env.HERMIT_INFRA_GATE || 'observe').toLowerCase();
  if (!INFRA_MODES.has(mode) || mode === 'off') return null;

  const labels = [...new Set(infraEdits.map((edit) => relativeLabel(edit.path, cwd)))].sort();
  const note =
    `本轮修改了验证基础设施：${labels.join('、')}。` +
    '确认没有放宽验证（删断言、跳过用例、改门禁/脚本/CI），并在提交说明里写清验证方式。';

  if (mode === 'observe') return { warning: `[verify-infra observe] ${note}` };

  const lastEdit = Math.max(...infraEdits.map((edit) => edit.index));
  const verified = commands.some(
    (command) => command.index > lastEdit && command.ok && isInfraVerification(command.command),
  );
  if (verified) return null;
  return {
    block: `[verify-infra enforce] ${note}改动后还没有成功的测试命令；先运行 pnpm verify（或对应包的测试）。`,
  };
}

function isInfraVerification(command) {
  const c = normalize(command);
  return (
    /\bpnpm\s+(run\s+)?(verify|test:unit|test:server|test:e2e|view:corpus)\b/.test(c) ||
    /\bpnpm\s+(-C|--dir)\s+\S+\s+(run\s+)?(test|test:[a-z0-9:-]+|verify|view:corpus)\b/.test(c) ||
    /\bplaywright\s+test\b/.test(c) ||
    /\bnode\s+--test\b/.test(c) ||
    /\btsx\s+--test\b/.test(c)
  );
}

function relativeLabel(p, cwd) {
  const rel = path.relative(cwd || process.cwd(), String(p));
  const label = rel && !rel.startsWith('..') ? rel : String(p);
  return label.replace(/\\/g, '/');
}

// ---------- transcript ----------

function isRealUser(entry) {
  if (entry?.type !== 'user' || entry.isSidechain) return false;
  // Skill/command output is stored as a user text row; it is not a new turn.
  if (entry.isMeta || entry.sourceToolUseID) return false;
  const content = entry.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  if (content.some((b) => b?.type === 'tool_result')) return false;
  return content.some((b) => b?.type === 'text' && String(b.text || '').trim());
}

function readTranscript(file) {
  const maxBytes = 32 * 1024 * 1024;
  const stat = fs.statSync(file);
  let text;
  if (stat.size <= maxBytes) {
    text = fs.readFileSync(file, 'utf8');
  } else {
    const fd = fs.openSync(file, 'r');
    try {
      const size = Math.min(maxBytes, stat.size);
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, stat.size - size);
      text = buffer.toString('utf8');
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    } finally {
      fs.closeSync(fd);
    }
  }

  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 跳过半行
    }
  }
  return out;
}

// ---------- 代码包判定 ----------

function isCode(p) {
  return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|sass|less)$/i.test(p);
}

function isIgnored(p, cwd) {
  const base = cwd || process.cwd();
  const rel = path.relative(base, path.resolve(base, String(p)));
  // worktree 位于主仓库的 .claude/worktrees 下；只按绝对路径子串判断会把
  // 整个 worktree 当成 Claude 配置目录，所以先换算成相对项目根的路径。
  const s =
    rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
      ? `/${rel.replace(/\\/g, '/')}`
      : String(p).replace(/\\/g, '/');
  return (
    s.includes('/node_modules/') ||
    s.includes('/docs/') ||
    s.includes('/tmp/') ||
    s.includes('/artifacts/') ||
    s.includes('/test-results/') ||
    s.includes('/playwright-report/') ||
    s.includes('/blob-report/') ||
    s.includes('/dist/') ||
    s.includes('/desktop/stage') ||
    s.includes('/desktop/dist') ||
    s.includes('/.claude/') ||
    s.includes('/reference/')
  );
}

function pkgOf(p) {
  const s = String(p).replace(/\\/g, '/');
  if (s.includes('/server/') || s.startsWith('server/') || s.includes('/packages/') || s.startsWith('packages/'))
    return 'server';
  if (s.includes('/web/') || s.startsWith('web/')) return 'web';
  if (s.includes('/desktop/') || s.startsWith('desktop/')) return 'desktop';
  if (s.includes('/tests/') || s.startsWith('tests/')) return 'tests';
  return null;
}

function covers(command, pkg) {
  const c = normalize(command);
  if (/\bpnpm\s+(run\s+)?verify\b/.test(c)) return true;
  if (
    /\b(pnpm\s+(run\s+)?test:e2e|pnpm\s+exec\s+playwright\s+test|npx\s+playwright\s+test|playwright\s+test)\b/.test(c)
  )
    return true;
  if (pkg === 'server') {
    return (
      /\bpnpm\s+(-C|--dir)\s+server\s+(run\s+)?(typecheck|test)\b/.test(c) ||
      /\bpnpm\s+(run\s+)?test:server\b/.test(c) ||
      (/\bpnpm\s+(run\s+)?(typecheck|test)\b/.test(c) && /\bserver\b/.test(c)) ||
      (/\btsc\s+--noEmit\b/.test(c) && /\bserver\b/.test(c))
    );
  }
  if (pkg === 'web') {
    return (
      /\bpnpm\s+(-C|--dir)\s+web\s+(run\s+)?build\b/.test(c) ||
      /\bpnpm\s+(-C|--dir)\s+web\s+exec\s+tsc\b/.test(c) ||
      /\bpnpm\s+(run\s+)?build\b/.test(c) ||
      (/\bpnpm\s+(run\s+)?(build|typecheck)\b/.test(c) && /\bweb\b/.test(c)) ||
      (/\btsc\s+--noEmit\b/.test(c) && /\bweb\b/.test(c))
    );
  }
  if (pkg === 'desktop') {
    return (
      /\bpnpm\s+(-C|--dir)\s+desktop\s+(run\s+)?typecheck\b/.test(c) ||
      (/\bpnpm\s+(run\s+)?typecheck\b/.test(c) && /\bdesktop\b/.test(c)) ||
      (/\btsc\s+--noEmit\b/.test(c) && /\bdesktop\b/.test(c))
    );
  }
  if (pkg === 'tests') {
    return /\bpnpm\s+(run\s+)?(typecheck:tests|test:unit)\b/.test(c);
  }
  return false;
}

function isCheckVerification(command) {
  const c = normalize(command);
  return (
    /\bpnpm\s+(run\s+)?check(?![\w:-])/.test(c) ||
    /\bpnpm\s+exec\s+biome\s+check\b/.test(c) ||
    /\bbiome\s+check\b/.test(c) ||
    /\bpnpm\s+(run\s+)?verify\b/.test(c)
  );
}

function isCssVerification(command) {
  const c = normalize(command);
  return (
    /\bpnpm\s+(run\s+)?build\b/.test(c) ||
    /\bpnpm\s+(-C|--dir)\s+web\s+(run\s+)?build\b/.test(c) ||
    /\bpnpm\s+(run\s+)?test:e2e\b/.test(c) ||
    /\bplaywright\s+test\b/.test(c)
  );
}

function isPerfSensitive(p) {
  const s = String(p).replace(/\\/g, '/');
  return /(^|\/)(web|server|desktop)\//.test(s) || /(^|\/)packages\/protocol\//.test(s);
}

function isPerfVerification(command) {
  const c = normalize(command);
  return (
    /\bpnpm\s+(run\s+)?perf:(build|gate|renderer|ledger|workload|mobile|multi-window|desktop-run|interactivity)\b/.test(
      c,
    ) || /\bcheck-interactivity-baseline\.mjs\b/.test(c)
  );
}

function pkgLabel(pkg) {
  if (pkg === 'server') return 'server';
  if (pkg === 'web') return 'web';
  if (pkg === 'desktop') return 'desktop';
  if (pkg === 'tests') return 'tests';
  if (pkg === 'web-css') return 'web 样式';
  return pkg;
}

function cmdForPkg(pkg) {
  if (pkg === 'server') return '`pnpm -C server typecheck`（或 `pnpm test:server`）';
  if (pkg === 'web') return '`pnpm -C web exec tsc --noEmit`（或 `pnpm build`）';
  if (pkg === 'desktop') return '`pnpm -C desktop typecheck`';
  if (pkg === 'tests') return '`pnpm typecheck:tests`（或 `pnpm test:unit`）';
  if (pkg === 'web-css') return '`pnpm build`（或 `pnpm test:e2e`）';
  return '`pnpm build`';
}

// ---------- PreToolUse: 直接推 main ----------

const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/**
 * 合并门禁先对分支跑 CI 再 ff 合并；直接 push main 会绕过它。这里只拦
 * 明确推 main 的 git push，推功能分支或在别的目录操作都不受影响。门禁
 * 脚本内部的 push 是子进程，不经过这个 hook。
 */
function checkMainPush(command, workdir) {
  if (process.env.HERMIT_ALLOW_MAIN_PUSH === '1') return null;

  for (const part of command.split(/\s*(?:&&|\|\||;|\|)\s*/)) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const gitIndex = tokens.findIndex((token) => token === 'git' || token.endsWith('/git'));
    if (gitIndex < 0) continue;

    let index = gitIndex + 1;
    let subcommand = '';
    while (index < tokens.length) {
      const token = tokens[index];
      if (!token.startsWith('-')) {
        subcommand = token;
        break;
      }
      index += GIT_VALUE_OPTIONS.has(token) ? 2 : 1;
    }
    if (subcommand !== 'push') continue;

    const after = tokens.slice(index + 1);
    const positional = after.filter((token) => !token.startsWith('-'));
    const refspecs = positional.slice(1).map((ref) => ref.replace(/^\+/, ''));
    const branch = currentBranch(workdir);
    const targetsMain = refspecs.some((ref) => {
      const destination = (ref.includes(':') ? ref.split(':').pop() : ref).replace(/^refs\/heads\//, '');
      return destination === 'main' || (destination === 'HEAD' && branch === 'main');
    });
    if (targetsMain) return mainPushDenial();

    // 没有显式 refspec 时推当前分支；--tags 只推标签，不算推 main。
    if (refspecs.length === 0 && !after.includes('--tags') && branch === 'main') {
      return mainPushDenial();
    }
  }
  return null;
}

function currentBranch(workdir) {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: workdir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function mainPushDenial() {
  return '直接推 main 会绕过合并门禁。本地合并用 `pnpm merge:local`（按改动范围本地跑检查后 ff）；同步远端或发版用 `pnpm merge:main`（推分支跑 CI，绿了才 ff 并推 main）。';
}

// ---------- PreToolUse: 提交门禁 ----------

function checkCommit(command, workdir) {
  if (!/\bgit\s+commit\b/.test(command)) return null;

  const message = extractCommitMessage(command);
  if (message !== null) {
    // Merge、Revert 和 autosquash 由工具生成，不要求项目格式。
    const exempt = /^(Merge|Revert|fixup!|squash!)/.test(message);
    if (!exempt) {
      const conventional = /^(feat|fix|docs|refactor|test|chore|perf|build|ci|style|revert)(\([^)]+\))?!?: .+/;
      if (!conventional.test(message)) {
        return '提交信息格式：type(scope): 描述（type 用 feat/fix/docs/refactor/test/chore/perf/build/ci/style/revert）。';
      }
    }
  }

  const files = stagedFiles(command, workdir);
  const sensitive = files.filter(isSensitivePath);
  if (sensitive.length) {
    return `拒绝提交密钥类文件：${sensitive.join(', ')}。请先 unstage 或加入 .gitignore。`;
  }

  return null;
}

function extractCommitMessage(command) {
  // 支持 -m "..." / --message="..."；没有 -m/-F 时不检查（由编辑器输入）。
  const match = command.match(/(?:^|\s)(?:-m|--message)(?:\s+|=)(['"])([\s\S]*?)\1/);
  if (match) return match[2];
  if (/(?:^|\s)(?:-F|--file)(?:\s+|=)/.test(command)) return null;
  return null;
}

function stagedFiles(command, workdir) {
  const args = ['diff', '--cached', '--name-only', '-z'];
  const outputs = [];
  try {
    outputs.push(execFileSync('git', args, { cwd: workdir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    // 不在 git 仓库或没有暂存区
  }
  if (/(?:^|\s)(?:-a|--all)(?:\s|$)/.test(command)) {
    try {
      outputs.push(
        execFileSync('git', ['diff', '--name-only', '-z'], {
          cwd: workdir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
    } catch {
      // ignore
    }
  }
  return outputs
    .join('\0')
    .split('\0')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isSensitivePath(p) {
  const s = String(p).replace(/\\/g, '/');
  return (
    /(^|\/)\.env(\.|$)/.test(s) ||
    /\.(pem|p12|pfx|key)$/i.test(s) ||
    /(^|\/)(id_rsa|id_ed25519|id_ecdsa)$/.test(s) ||
    /(^|\/)(\.npmrc|\.netrc|\.git-credentials)$/.test(s)
  );
}

// ---------- 输出 ----------

function deny(reason) {
  writeJson({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function normalize(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
