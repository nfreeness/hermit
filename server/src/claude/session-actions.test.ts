import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';

/**
 * 重命名、分叉、删除是运行时自己的原生操作。每个动作按自己的能力位放行，
 * 不能因为「UI 只给 Claude 显示」就假设请求一定来自 Claude。Codex 的改名
 * 与删除走一次性的 app-server 请求，测试注入假的请求函数，不 spawn 进程。
 *
 * `session-actions.ts` 拉入 `config.ts`，状态目录必须在模块图加载前设置。
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-actions-'));
process.env.HOME = path.join(stateDir, 'home');
process.env.HERMIT_STATE_DIR = path.join(stateDir, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'claude');
process.env.CODEX_HOME = path.join(stateDir, 'codex');

const { registerHarness, setRecordedBackendSource } = await import('../agent/registry.js');
const { CodedError } = await import('../coded-error.js');
const {
  deleteSessionAction,
  deleteSessionRecord,
  forkSessionAction,
  preparePlanApprovalAction,
  relocateSessionAction,
  renameSessionAction,
} = await import('./session-actions.js');
const { getSessionState, recordSessionOrigin } = await import('../state/app-state.js');
// Production installs this in index.ts; read the recorded backend from state.
setRecordedBackendSource((sessionId) => getSessionState(sessionId).backend ?? null);
const { PromptStore } = await import('../agent/system-prompts.js');
const prompts = new PromptStore();

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function summary(id: string, backend: SessionSummary['backend'], projectPath: string): SessionSummary {
  return {
    id,
    backend,
    projectId: projectPath,
    projectPath,
    title: '旧标题',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
  };
}

function declareHarness(
  backend: 'claude-code' | 'codex',
  features: string[],
  owned: string,
  projectPath: string,
  hasDetail: boolean,
  extras: { listed?: string[]; files?: string[] } = {},
): void {
  const listedIds = new Set([...(hasDetail ? [owned] : []), ...(extras.listed ?? [])]);
  const fileIds = new Set(extras.files ?? []);
  registerHarness({
    backend,
    features,
    builtinPrompts: [{ id: backend === 'codex' ? 'runtime_default' : 'claude_code', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('this test does not run a harness');
    },
    transcript: {
      listSessions: () => (hasDetail ? [summary(owned, backend, projectPath)] : []),
      listedSummary: (id: string) => (listedIds.has(id) ? summary(id, backend, projectPath) : null),
      getSession: (id: string) =>
        hasDetail && id === owned
          ? {
              summary: summary(id, backend, projectPath),
              items: [
                { kind: 'assistant', id: 'msg-1', timestamp: null, blocks: [], turnId: 'turn-9' },
                { kind: 'assistant', id: 'msg-2', timestamp: null, blocks: [], turnId: 'turn-10' },
              ],
              turns: [
                { id: 'turn-9', nativeId: 'turn-native-9', startedAt: null, endedAt: null, source: 'span' },
                { id: 'turn-10', startedAt: null, endedAt: null, source: 'span' },
              ],
            }
          : null,
    } as never,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: (id: string) => id === owned || listedIds.has(id) || fileIds.has(id),
    transcriptFile: (id: string) => (fileIds.has(id) ? `${projectPath}/${id}.jsonl` : null),
  } as never);
}

// Claude 只验证能力检查放行；会话文件不存在，动作随后以「会话不存在」失败。
declareHarness('claude-code', ['rename', 'delete', 'fork', 'relocate'], 'claude-session', '/work/claude', false);
// Codex 的摘要可以从读侧拿到，改名/删除/分叉会真正走到注入的请求函数。
declareHarness('codex', ['rename', 'delete', 'fork'], 'codex-session', '/work/codex', true, {
  listed: ['codex-listed-only'],
  files: ['codex-file-only'],
});

function isUnsupported(error: unknown): boolean {
  return error instanceof CodedError && error.code === 'session_backend_unsupported';
}

test('Claude 会话的改名、删除、分叉都通过能力检查', async () => {
  // 这里没有可解析的 transcript 文件，放行后会以「会话不存在」失败——
  // 这正是能力检查已经通过的证据，而不是被误判成后端不支持。
  await assert.rejects(
    renameSessionAction('claude-session', '新标题'),
    (error: unknown) => error instanceof Error && !(error instanceof CodedError),
  );
  await assert.rejects(
    deleteSessionAction('claude-session', prompts),
    (error: unknown) => error instanceof Error && !(error instanceof CodedError),
  );
  await assert.rejects(
    forkSessionAction('claude-session', {}, prompts),
    (error: unknown) => error instanceof Error && !(error instanceof CodedError),
  );
});

test('Codex 改名走 thread/name/set，删除走 thread/delete', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
  };

  const renamed = await renameSessionAction('codex-session', '  新标题  ', { codexRequest });
  assert.equal(renamed.projectPath, '/work/codex');
  assert.equal(renamed.title, '新标题');
  assert.equal(renamed.backend, 'codex');
  assert.deepEqual(calls[0], {
    method: 'thread/name/set',
    params: { threadId: 'codex-session', name: '新标题' },
    cwd: '/work/codex',
  });

  const deleted = await deleteSessionAction('codex-session', prompts, { codexRequest });
  assert.equal(deleted.projectPath, '/work/codex');
  assert.deepEqual(calls[1], {
    method: 'thread/delete',
    params: { threadId: 'codex-session' },
    cwd: '/work/codex',
  });
});

test('rename returns the trimmed and bounded title actually written', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
  };
  const long = '标'.repeat(240);
  const renamed = await renameSessionAction('codex-session', `   ${long}   `, { codexRequest });
  assert.equal(renamed.title, '标'.repeat(200));
  assert.equal(renamed.backend, 'codex');
  assert.equal(calls[0]?.method, 'thread/name/set');
  assert.equal(calls[0]?.params.name, '标'.repeat(200));
});

test('删除无法解析的会话时用起点记录里的目录走原生删除', async () => {
  await recordSessionOrigin('codex-corrupt', {
    backend: 'codex',
    projectPath: '/work/codex',
    titleSeed: '旧标题',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
  };

  const deleted = await deleteSessionAction('codex-corrupt', prompts, { codexRequest });
  assert.equal(deleted.projectPath, '/work/codex');
  assert.deepEqual(calls[0], {
    method: 'thread/delete',
    params: { threadId: 'codex-corrupt' },
    cwd: '/work/codex',
  });
  assert.deepEqual(getSessionState('codex-corrupt'), {});
});

test('只删除还没有运行时文件的起点记录', async () => {
  await recordSessionOrigin('record-only', {
    backend: 'claude-code',
    projectPath: '/work/claude',
    titleSeed: '旧标题',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  await deleteSessionRecord('record-only', prompts);
  assert.deepEqual(getSessionState('record-only'), {});
});

test('池模式合成摘要不会让 record-only 删除发出原生 thread/delete', async () => {
  await recordSessionOrigin('record-only-pool', {
    backend: 'codex',
    projectPath: '/work/codex',
    titleSeed: '旧标题',
    startedAt: '2026-01-02T00:00:00.000Z',
    runId: 'run-test',
  });
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
  };
  await deleteSessionRecord('record-only-pool', prompts, {
    resolveSummary: async (id) => summary(id, 'codex', '/work/codex'),
    codexRequest,
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(getSessionState('record-only-pool'), {});
});

test('仍有实际转录文件或 listed 投影时，record-only 删除仍转交原生删除', async () => {
  for (const [id, kind] of [
    ['codex-file-only', 'file'],
    ['codex-listed-only', 'listed'],
  ] as const) {
    await recordSessionOrigin(id, {
      backend: 'codex',
      projectPath: '/work/codex',
      titleSeed: '旧标题',
      startedAt: '2026-01-02T00:00:00.000Z',
      runId: 'run-test',
    });
    const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
    const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
      calls.push(request);
    };
    await deleteSessionRecord(id, prompts, {
      resolveSummary: async (sessionId) => summary(sessionId, 'codex', '/work/codex'),
      codexRequest,
    });
    assert.equal(calls.length, 1, kind);
    assert.equal(calls[0]!.method, 'thread/delete', kind);
    assert.deepEqual(calls[0]!.params, { threadId: id }, kind);
    assert.deepEqual(getSessionState(id), {}, kind);
  }
});

test('Codex 分叉走 thread/fork，并按 Claude 语义写标题', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
    if (request.method === 'thread/fork') return { thread: { id: 'codex-fork' } };
    return {};
  };

  const result = await forkSessionAction('codex-session', {}, prompts, { codexRequest });
  assert.equal(result.sessionId, 'codex-fork');
  assert.equal(result.projectPath, '/work/codex');
  assert.deepEqual(calls[0], {
    method: 'thread/fork',
    params: { threadId: 'codex-session' },
    cwd: '/work/codex',
  });
  assert.deepEqual(calls[1], {
    method: 'thread/name/set',
    params: { threadId: 'codex-fork', name: '[Fork] 旧标题' },
    cwd: '/work/codex',
  });
});

test('Codex 从一条回复分叉时把条目解析成回合', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
    if (request.method === 'thread/fork') return { thread: { id: 'codex-fork' } };
    return {};
  };

  await forkSessionAction('codex-session', { upToMessageId: 'msg-1', title: '我的分叉' }, prompts, { codexRequest });
  assert.deepEqual(calls[0], {
    method: 'thread/fork',
    params: { threadId: 'codex-session', lastTurnId: 'turn-native-9' },
    cwd: '/work/codex',
  });
  assert.deepEqual(calls[1], {
    method: 'thread/name/set',
    params: { threadId: 'codex-fork', name: '我的分叉' },
    cwd: '/work/codex',
  });

  // 读侧回合没有原生 id 时退回 UI id（老 rollout 只有原生 id，两者相同）。
  await forkSessionAction('codex-session', { upToMessageId: 'msg-2' }, prompts, { codexRequest });
  assert.deepEqual(calls[2], {
    method: 'thread/fork',
    params: { threadId: 'codex-session', lastTurnId: 'turn-10' },
    cwd: '/work/codex',
  });

  // 不在读侧条目里的 id 不能猜一个切点。
  await assert.rejects(
    forkSessionAction('codex-session', { upToMessageId: 'missing' }, prompts, { codexRequest }),
    /无法从这里分叉/,
  );
});

test('Codex 的消息级分叉也接受回合 id', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
    if (request.method === 'thread/fork') return { thread: { id: 'codex-fork' } };
    return {};
  };

  // The client's fork point is the row's turn id, resolved to the native one.
  await forkSessionAction('codex-session', { upToMessageId: 'turn-9' }, prompts, { codexRequest });
  assert.deepEqual(calls[0], {
    method: 'thread/fork',
    params: { threadId: 'codex-session', lastTurnId: 'turn-native-9' },
    cwd: '/work/codex',
  });

  // A turn without a native id keeps the UI id, as the item path does.
  await forkSessionAction('codex-session', { upToMessageId: 'turn-10' }, prompts, { codexRequest });
  assert.deepEqual(calls[2], {
    method: 'thread/fork',
    params: { threadId: 'codex-session', lastTurnId: 'turn-10' },
    cwd: '/work/codex',
  });
});

test('Codex 分叉失败原样上抛，不写标题', async () => {
  const calls: string[] = [];
  const codexRequest = async (request: { method: string }) => {
    calls.push(request.method);
    throw new Error('thread not found');
  };
  await assert.rejects(forkSessionAction('codex-session', {}, prompts, { codexRequest }), /thread not found/);
  assert.deepEqual(calls, ['thread/fork']);
});

test('批准后的 Codex 计划转成下一回合的提示词', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexSequence = async (requests: { method: string; params: Record<string, unknown>; cwd: string }[]) => {
    calls.push(...requests);
    return requests.map(() => ({ prompt: 'Implement the plan.' }));
  };

  const result = await preparePlanApprovalAction('codex-session', '# 计划\n\n1. 改代码', { codexSequence });
  assert.deepEqual(result, { ok: true, prompt: 'Implement the plan.' });
  // Resume first, then the plan: both on the one connection the sequence owns.
  assert.deepEqual(calls[0], { method: 'thread/resume', params: { threadId: 'codex-session' }, cwd: '/work/codex' });
  assert.deepEqual(calls[1], {
    method: 'thread/prepareApprovedPlan',
    params: { threadId: 'codex-session', markdown: '# 计划\n\n1. 改代码' },
    cwd: '/work/codex',
  });
});

test('计划批准只属于 Codex，Claude 走自己的审批卡', async () => {
  await assert.rejects(preparePlanApprovalAction('claude-session', '# 计划'), isUnsupported);
  await assert.rejects(preparePlanApprovalAction('nobody-owns-this', '# 计划'), isUnsupported);
});

test('没有声明 fork 的后端拒绝分叉，并返回稳定错误码', async () => {
  // 两个已发布的运行时都声明了 fork；这条用例把 Codex 临时降为没有 fork，
  // 证明动作读的是能力声明。结束后恢复共享注册，后面的用例照常用。
  declareHarness('codex', ['rename', 'delete'], 'codex-session', '/work/codex', true);
  try {
    await assert.rejects(forkSessionAction('codex-session', {}, prompts), isUnsupported);
  } finally {
    declareHarness('codex', ['rename', 'delete', 'fork'], 'codex-session', '/work/codex', true);
  }
});

test('没有任何运行时认领的会话也被拒绝', async () => {
  await assert.rejects(renameSessionAction('nobody-owns-this', '新标题'), isUnsupported);
  await assert.rejects(deleteSessionAction('nobody-owns-this', prompts), isUnsupported);
});

test('Codex safe fork 使用计划给出的 lastTurnId 并校验结果', async () => {
  const calls: { method: string; params: Record<string, unknown>; cwd: string }[] = [];
  const codexRequest = async (request: { method: string; params: Record<string, unknown>; cwd: string }) => {
    calls.push(request);
    if (request.method === 'thread/fork') return { thread: { id: 'codex-safe-fork' } };
    return {};
  };
  const verified: string[] = [];
  const result = await forkSessionAction(
    'codex-session',
    {
      title: '安全分叉',
      safe: {
        mode: 'last-completed-turn',
        lastTurnId: 'turn-native-9',
        verify: async (id, projectPath) => {
          verified.push(`${id}@${projectPath}`);
          return true;
        },
      },
    },
    prompts,
    { codexRequest },
  );
  assert.equal(result.sessionId, 'codex-safe-fork');
  assert.deepEqual(calls[0], {
    method: 'thread/fork',
    params: { threadId: 'codex-session', lastTurnId: 'turn-native-9' },
    cwd: '/work/codex',
  });
  assert.deepEqual(verified, ['codex-safe-fork@/work/codex']);
  assert.equal(getSessionState('codex-safe-fork').backend, 'codex');
});

test('safe fork 校验失败回调清理并抛出 session_fork_changed', async () => {
  const codexRequest = async (request: { method: string }) => {
    if (request.method === 'thread/fork') return { thread: { id: 'codex-safe-bad' } };
    return {};
  };
  const failed: string[] = [];
  await assert.rejects(
    forkSessionAction(
      'codex-session',
      {
        safe: {
          mode: 'last-completed-turn',
          lastTurnId: 'turn-native-9',
          verify: async () => false,
          onVerifyFailed: async (id, projectPath) => {
            failed.push(`${id}@${projectPath}`);
          },
        },
      },
      prompts,
      { codexRequest },
    ),
    (error: unknown) => error instanceof CodedError && error.code === 'session_fork_changed',
  );
  assert.deepEqual(failed, ['codex-safe-bad@/work/codex']);
  assert.deepEqual(getSessionState('codex-safe-bad'), {});
});

test('Claude 会话移动走原生 setCwd，未信任时返回 needs_trust', async () => {
  const calls: { target: string; options?: { trustAccepted?: boolean; trustedDirectory?: string } }[] = [];
  let seenOptions: Record<string, unknown> | undefined;
  let closed = 0;
  const result = await relocateSessionAction(
    'claude-session',
    '/repo/b',
    {},
    {
      resolveSummary: () => summary('claude-session', 'claude-code', '/repo/a'),
      relocateQuery: ({ options }) => {
        seenOptions = options as Record<string, unknown>;
        return {
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
          setCwd: async (target: string, trust?: { trustAccepted?: boolean; trustedDirectory?: string }) => {
            calls.push({ target, options: trust });
            return { status: 'needs_trust', directory: '/repo/b', trust_root: '/repo' };
          },
          close: () => {
            closed += 1;
          },
        } as never;
      },
    },
  );
  assert.deepEqual(result, {
    ok: false,
    status: 'needs_trust',
    directory: '/repo/b',
    trustRoot: '/repo',
  });
  assert.deepEqual(calls, [{ target: '/repo/b', options: undefined }]);
  assert.equal(closed, 1);
  assert.equal(seenOptions?.cwd, '/repo/a');
  assert.equal(seenOptions?.resume, 'claude-session');
  assert.equal(seenOptions?.permissionMode, 'default');
  assert.deepEqual(seenOptions?.settingSources, ['user']);
  assert.deepEqual(seenOptions?.settings, { disableAllHooks: true });
  assert.equal(seenOptions?.strictMcpConfig, true);
  assert.deepEqual(seenOptions?.mcpServers, {});
  assert.deepEqual(seenOptions?.tools, []);
});

test('确认信任后重发 setCwd 并返回移动结果', async () => {
  const calls: { target: string; options?: { trustAccepted?: boolean; trustedDirectory?: string } }[] = [];
  const result = await relocateSessionAction(
    'claude-session',
    '/repo/b',
    { trustAccepted: true, trustedDirectory: '/repo/b' },
    {
      resolveSummary: () => summary('claude-session', 'claude-code', '/repo/a'),
      relocateQuery: () =>
        ({
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
          setCwd: async (target: string, trust?: { trustAccepted?: boolean; trustedDirectory?: string }) => {
            calls.push({ target, options: trust });
            return { status: 'ok', cwd: '/repo/b', changed: true, transcript_relocated: true };
          },
          close: () => undefined,
        }) as never,
    },
  );
  assert.deepEqual(calls, [{ target: '/repo/b', options: { trustAccepted: true, trustedDirectory: '/repo/b' } }]);
  assert.deepEqual(result, {
    ok: true,
    status: 'relocated',
    sessionId: 'claude-session',
    projectPath: '/repo/b',
    changed: true,
  });
});

test('移动失败、未移动记录与超时都返回稳定错误码', async () => {
  const deps = (setCwd: () => Promise<unknown>, timeoutMs?: number) => ({
    resolveSummary: () => summary('claude-session', 'claude-code', '/repo/a'),
    relocateQuery: () =>
      ({
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }),
        setCwd,
        close: () => undefined,
      }) as never,
    relocateTimeoutMs: timeoutMs,
  });
  await assert.rejects(
    relocateSessionAction(
      'claude-session',
      '/repo/b',
      {},
      deps(async () => ({ status: 'error' })),
    ),
    (error: unknown) => error instanceof CodedError && error.code === 'session_relocate_failed',
  );
  await assert.rejects(
    relocateSessionAction(
      'claude-session',
      '/repo/b',
      {},
      deps(async () => ({ status: 'ok', cwd: '/repo/b', transcript_relocated: false })),
    ),
    (error: unknown) => error instanceof CodedError && error.code === 'session_relocate_failed',
  );
  await assert.rejects(
    relocateSessionAction(
      'claude-session',
      '/repo/b',
      {},
      deps(() => new Promise(() => {}), 10),
    ),
    (error: unknown) =>
      error instanceof CodedError && error.code === 'session_relocate_failed' && /超时/.test(error.message),
  );
});

test('确认信任但缺少信任目录时在请求前拒绝', async () => {
  let queried = false;
  await assert.rejects(
    relocateSessionAction(
      'claude-session',
      '/repo/b',
      { trustAccepted: true },
      {
        resolveSummary: () => summary('claude-session', 'claude-code', '/repo/a'),
        relocateQuery: () => {
          queried = true;
          throw new Error('should not query');
        },
      },
    ),
    (error: unknown) => error instanceof CodedError && error.code === 'session_relocate_failed',
  );
  assert.equal(queried, false);
});

test('不支持 relocate 的运行时会被能力位拒绝', async () => {
  await assert.rejects(
    relocateSessionAction(
      'codex-session',
      '/repo/b',
      {},
      {
        resolveSummary: () => summary('codex-session', 'codex', '/work/codex'),
      },
    ),
    isUnsupported,
  );
  declareHarness('claude-code', ['rename', 'delete', 'fork'], 'claude-session', '/work/claude', false);
  try {
    await assert.rejects(
      relocateSessionAction(
        'claude-session',
        '/repo/b',
        {},
        {
          resolveSummary: () => summary('claude-session', 'claude-code', '/work/claude'),
        },
      ),
      isUnsupported,
    );
  } finally {
    declareHarness('claude-code', ['rename', 'delete', 'fork', 'relocate'], 'claude-session', '/work/claude', false);
  }
});

test('safe fork 缺少切点时返回 session_fork_unavailable', async () => {
  const codexRequest = async () => ({});
  await assert.rejects(
    forkSessionAction('codex-session', { safe: { mode: 'last-completed-turn' } }, prompts, { codexRequest }),
    (error: unknown) => error instanceof CodedError && error.code === 'session_fork_unavailable',
  );
  await assert.rejects(
    forkSessionAction('codex-session', { safe: { mode: 'full' } }, prompts, { codexRequest }),
    (error: unknown) => error instanceof CodedError && error.code === 'session_fork_unavailable',
  );
  await assert.rejects(
    forkSessionAction('claude-session', { safe: { mode: 'last-completed-turn' } }, prompts, {
      resolveSummary: () => summary('claude-session', 'claude-code', '/work/claude'),
    }),
    (error: unknown) => error instanceof CodedError && error.code === 'session_fork_unavailable',
  );
});
