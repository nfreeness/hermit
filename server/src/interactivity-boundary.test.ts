import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

/**
 * Interaction boundary guard.
 *
 * Hot request/broadcast paths must not reach synchronous filesystem, SQLite or
 * process calls on the main thread. This test does two things:
 *
 * 1. Counts every direct synchronous sink call in production server sources and
 *    compares the file/API census exactly with a reviewed allowlist. Any new
 *    call site (or a new file) fails until it is removed or the allowlist is
 *    deliberately updated with a reason and an owner.
 * 2. Builds the static call graph (including synchronous array callbacks and
 *    Promise executors), blocks propagation at a small reviewed set of cached
 *    boundary helpers, and requires the selected hot request/WS roots to have
 *    zero reachable synchronous sinks. This catches helpers such as
 *    canonicalPath/transcriptFileVersion/hasCurrentTail/reloadPricingIfChanged
 *    that a direct-call census alone would miss.
 */
const serverSrc = path.dirname(fileURLToPath(import.meta.url));

interface SinkExemption {
  sinks: Record<string, number>;
  reason: string;
  owner: string;
}

// Prettier-style: keep the reviewed census in one place near the top so a diff
// that adds a sync call is easy to review against the reason/owner.
const REVIEWED_SINKS: Record<string, SinkExemption> = {
  'agent/capabilities.ts': {
    sinks: { realpathSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'agent/inventory.ts': {
    sinks: { existsSync: 1, realpathSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'agent/run-spool.ts': {
    sinks: { chmodSync: 1, mkdirSync: 1, readdirSync: 1, rmSync: 1 },
    reason: 'spool 目录首次创建与孤儿 spool 清理（启动/worker 恢复路径）',
    owner: 'worker/启动路径',
  },
  'agent/system-prompts.ts': {
    sinks: {
      copyFileSync: 1,
      existsSync: 3,
      mkdirSync: 2,
      readdirSync: 1,
      readFileSync: 4,
      renameSync: 1,
      unlinkSync: 3,
      writeFileSync: 1,
    },
    reason: '按需页面/写路径/首次 binding 探测；summary 热路径只读已有缓存',
    owner: '按需页面/缓存后续异步化',
  },
  'agent/task-outputs.ts': {
    sinks: { closeSync: 1, openSync: 1, readSync: 1, statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'cli/index.ts': {
    sinks: { realpathSync: 2 },
    reason: 'Electron-free CLI 一次性命令进程（非 server 请求/广播热路径）：解析入口与归档根目录',
    owner: 'CLI / 便携运行时维护者',
  },
  'cli/install.ts': {
    sinks: { chmodSync: 1, existsSync: 1, mkdirSync: 1, renameSync: 1, writeFileSync: 1 },
    reason: 'Electron-free CLI 一次性命令进程：安装时写包装脚本与 runtime 布局，不在 server 热路径',
    owner: 'CLI / 便携运行时维护者',
  },
  'cli/logs.ts': {
    sinks: { closeSync: 1, existsSync: 1, openSync: 1, readFileSync: 1, readSync: 1, statSync: 1 },
    reason: 'Electron-free CLI logs 命令：一次性读取日志尾部并脱敏，不进入 server 请求/广播路径',
    owner: 'CLI / 便携运行时维护者',
  },
  'cli/open.ts': {
    sinks: { existsSync: 1 },
    reason: 'Electron-free CLI open 命令：只检查 token 文件是否存在，不读取令牌',
    owner: 'CLI / 便携运行时维护者',
  },
  'cli/runtimeState.ts': {
    sinks: { existsSync: 4, lstatSync: 3, readFileSync: 5, readdirSync: 1, realpathSync: 1, statSync: 1 },
    reason:
      'Electron-free CLI 一次性命令进程：读取隔离 home 的运行时/升级状态、归档 manifest 与 SHA256SUMS 树校验，不在 server 热路径',
    owner: 'CLI / 便携运行时维护者',
  },
  'cli/upgrade.ts': {
    sinks: { readFileSync: 1 },
    reason: 'Electron-free CLI upgrade 命令：读取 server.json 校验切换目标身份，不在 server 热路径',
    owner: 'CLI / 便携运行时维护者',
  },
  'claude/background-jobs.ts': {
    sinks: { readdirSync: 1, readFileSync: 1, statSync: 1 },
    reason: 'Claude 后台任务 jobs 目录共享快照异步刷新；同步定点读只服务既有 guardSync boundary',
    owner: '后续异步刷新（与 session-registry 同批）',
  },
  'claude/backups.ts': {
    sinks: { existsSync: 3, mkdirSync: 1, readdirSync: 2, readFileSync: 1, statSync: 1, unlinkSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/capabilities.ts': {
    sinks: { realpathSync: 1, statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'claude/changes.ts': {
    sinks: { closeSync: 1, openSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/extension-version.ts': {
    sinks: { statSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/extensions.ts': {
    sinks: { existsSync: 7, readdirSync: 2, readFileSync: 3, statSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/fsutil.ts': {
    sinks: {
      existsSync: 1,
      mkdirSync: 1,
      realpathSync: 1,
      renameSync: 1,
      statSync: 1,
      unlinkSync: 1,
      writeFileSync: 1,
    },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'claude/parser.ts': {
    sinks: {
      closeSync: 7,
      existsSync: 1,
      fstatSync: 4,
      openSync: 7,
      readdirSync: 3,
      readFileSync: 1,
      readSync: 6,
      statSync: 7,
    },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'claude/plan-file.ts': {
    sinks: { readFileSync: 2, statSync: 2 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/session-registry.ts': {
    sinks: { existsSync: 1, readdirSync: 1, readFileSync: 1, statSync: 1 },
    reason: '外部会话注册表 400ms 短缓存扫描；缓存 miss 时同步读 registry 目录/文件',
    owner: '后续异步刷新（保留现有短缓存语义）',
  },
  'claude/settings-probe.ts': {
    sinks: { mkdirSync: 1, mkdtempSync: 1, rmSync: 1, writeFileSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/settings.ts': {
    sinks: { existsSync: 4, lstatSync: 1, readFileSync: 3, realpathSync: 1, statSync: 1, unlinkSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/store.ts': {
    sinks: { closeSync: 1, openSync: 1 },
    reason: 'Claude 旧同步详情端口与 fork 点同步读（生产详情走交互 worker）；保留给旧接口/测试',
    owner: 'worker/旧同步详情端口',
  },
  'claude/subagents.ts': {
    sinks: { closeSync: 2, existsSync: 1, openSync: 2, readdirSync: 1, statSync: 2 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'claude/turn-end-refresh.ts': {
    sinks: { statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'claude/turn-review.ts': {
    sinks: { statSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'claude/worktree-root.ts': {
    sinks: { existsSync: 2, readFileSync: 1, statSync: 2 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'codex/connection.ts': {
    sinks: { statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'codex/control.ts': {
    sinks: { existsSync: 1, statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'codex/driver/warm.ts': {
    sinks: { realpathSync: 1, statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'codex/extensions.ts': {
    sinks: { existsSync: 1, readFileSync: 1 },
    reason:
      '按需页面或已有短缓存/首次探测（extensions、settings、session-registry、background-jobs、system-prompts、能力清单等）读取',
    owner: '按需页面/缓存后续异步化（现有缓存语义先保留）',
  },
  'codex/inventory.ts': {
    sinks: { statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'codex/rollout/io.ts': {
    sinks: {
      closeSync: 3,
      existsSync: 1,
      fstatSync: 1,
      openSync: 3,
      readdirSync: 1,
      readFileSync: 1,
      readSync: 1,
      statSync: 3,
    },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'codex/rollout/parse.ts': {
    sinks: { statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'codex/rollout/scan.ts': {
    sinks: { existsSync: 1, readdirSync: 2, statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'codex/rollout/transcript.ts': {
    sinks: { existsSync: 2 },
    reason: 'Codex 旧同步详情/分叉端口（生产详情走交互 worker）；按需调用时才解析',
    owner: 'worker/旧同步详情端口',
  },
  'codex/rollout/view.ts': {
    sinks: { readFileSync: 1, statSync: 2 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'codex/subagents.ts': {
    sinks: { statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'codex/watch.ts': {
    sinks: { existsSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'config.ts': {
    sinks: {
      chmodSync: 2,
      closeSync: 3,
      existsSync: 7,
      fstatSync: 1,
      mkdirSync: 7,
      openSync: 3,
      readFileSync: 10,
      readdirSync: 1,
      renameSync: 4,
      statSync: 7,
      unlinkSync: 13,
      writeFileSync: 4,
    },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'costs/index.ts': {
    sinks: { existsSync: 1, rmSync: 1 },
    reason: '模块加载时一次性清理旧版 JSON 费用缓存目录',
    owner: '启动/一次性升级清理',
  },
  'costs/indexer.ts': {
    sinks: { statSync: 2 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'costs/sources/claude-code/scan.ts': {
    sinks: { existsSync: 4, readdirSync: 3, statSync: 2 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'costs/sources/codex/scan.ts': {
    sinks: { existsSync: 2, readdirSync: 1, statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'costs/store/schema.ts': {
    sinks: { DatabaseSync: 3, existsSync: 1, mkdirSync: 1, renameSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'costs/tariffs/store.ts': {
    sinks: { existsSync: 1, readFileSync: 1, statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'extensions/icons.ts': {
    sinks: { readFileSync: 1, realpathSync: 2, statSync: 2 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'http/file-image-url.ts': {
    sinks: { closeSync: 1, openSync: 1, readSync: 1, realpathSync: 1, statSync: 1 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'http/files.ts': {
    sinks: { readdirSync: 1, realpathSync: 2, spawnSync: 2, statSync: 1 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'http/path-policy.ts': {
    sinks: { realpathSync: 1 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'http/paths.ts': {
    sinks: { realpathSync: 1 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'http/session-export.ts': {
    sinks: { statSync: 1 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'server-boot.ts': {
    sinks: { existsSync: 5, readFileSync: 2, statSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'logging/config.ts': {
    sinks: { readFileSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'logging/diagnostics-export.ts': {
    sinks: { closeSync: 1, openSync: 1, readdirSync: 1, readSync: 1, statSync: 1 },
    reason: '仅诊断导出/日志读取/性能观测（HERMIT_PERF_OBSERVE=1）使用，不进入用户请求主流程',
    owner: '诊断/观察模块',
  },
  'logging/lifecycle.ts': {
    sinks: { readFileSync: 1, unlinkSync: 2 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'logging/read.ts': {
    sinks: { closeSync: 1, openSync: 1, readSync: 1, statSync: 1 },
    reason: '仅诊断导出/日志读取/性能观测（HERMIT_PERF_OBSERVE=1）使用，不进入用户请求主流程',
    owner: '诊断/观察模块',
  },
  'observability/perf.ts': {
    sinks: { DatabaseSync: 1, existsSync: 1, statSync: 1 },
    reason: '仅诊断导出/日志读取/性能观测（HERMIT_PERF_OBSERVE=1）使用，不进入用户请求主流程',
    owner: '诊断/观察模块',
  },
  'process/executable.ts': {
    sinks: { existsSync: 2 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'process/registry.ts': {
    sinks: { existsSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'read-model/freshness.ts': {
    sinks: { closeSync: 1, openSync: 1, readSync: 1, statSync: 1 },
    reason: 'watcher 事件主线程同步增量 open/read/stat；不是请求/广播直达路径',
    owner: '后续 watcher 读取异步化',
  },
  'read-model/persist.ts': {
    sinks: { existsSync: 1, mkdirSync: 1, readFileSync: 1, unlinkSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'read-model/store-worker.ts': {
    sinks: { existsSync: 1, statSync: 1, unlinkSync: 2 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'read-model/store.ts': {
    sinks: {
      chmodSync: 2,
      DatabaseSync: 3,
      existsSync: 6,
      mkdirSync: 1,
      readdirSync: 1,
      renameSync: 2,
      rmSync: 2,
      statSync: 2,
    },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'runner/applier.ts': {
    sinks: { readFileSync: 1 },
    reason: 'Runner outbox ack 文件读取，仅 F1 开启且启动/drain 消费时使用（F1 默认关）',
    owner: 'Runner 存储维护者（P1a）',
  },
  'runner/outbox.ts': {
    sinks: {
      appendFileSync: 1,
      existsSync: 2,
      mkdirSync: 2,
      readFileSync: 1,
      renameSync: 1,
      unlinkSync: 1,
      writeFileSync: 1,
    },
    reason:
      'Runner outbox 追加/压缩与 meta 原子写入；F1 开启时会在 run 事件与任务清单帧写回路径同步落盘（F1 默认关），异步化后续评估',
    owner: 'Runner 存储维护者（P1a）',
  },
  'runner/session-runtime.ts': {
    sinks: { existsSync: 1, readFileSync: 1, renameSync: 1 },
    reason: 'Runner session-runtime 快照读取、损坏文件隔离与原子保存，仅 F1 开启的写回路径，不在请求/广播热路径',
    owner: 'Runner 存储维护者（P1a）',
  },
  'state/app-state.ts': {
    sinks: { mkdirSync: 1, readFileSync: 1 },
    reason: '启动、配置写锁/恢复、进程锁、watcher 或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'state/attachments.ts': {
    sinks: { existsSync: 3, mkdirSync: 1, writeFileSync: 2 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'state/instance.ts': {
    sinks: {
      appendFileSync: 1,
      closeSync: 1,
      existsSync: 1,
      linkSync: 2,
      openSync: 1,
      readFileSync: 3,
      renameSync: 1,
      unlinkSync: 4,
      writeSync: 2,
    },
    reason:
      '启动、配置写锁/恢复、进程锁、watcher、托管服务忙碌退出记录或一次性清理路径；请求/广播主路径已读内存快照或异步结果',
    owner: '启动/写路径维护者（后续只单独评估异步锁与 watcher 读取）',
  },
  'state/runtime-marker.ts': {
    sinks: { readFileSync: 1 },
    reason: '启动时读取一次运行时身份标记（<buildDir>/.hermit-runtime.json），不在请求热路径',
    owner: '启动生命周期维护者',
  },
  'state/stop-marker.ts': {
    sinks: { closeSync: 1, mkdirSync: 1, openSync: 1, readFileSync: 1, renameSync: 1, unlinkSync: 2, writeSync: 1 },
    reason: '显式停止与启动清理路径的一次性标记文件原子读写，不在请求/广播热路径',
    owner: '停机生命周期维护者',
  },
  'state/task-inventory.ts': {
    sinks: { rmSync: 1 },
    reason: '清理任务清单目录（写/清理路径）；请求读取已改为内存缓存、启动异步预加载',
    owner: '任务清单写/清理路径',
  },
  'transcript/bounded-read.ts': {
    sinks: { closeSync: 1, fstatSync: 1, openSync: 1, readSync: 1, statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'transcript/checkpoint.ts': {
    sinks: { closeSync: 2, openSync: 2, readSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'transcript/detail-clock.ts': {
    sinks: { DatabaseSync: 1, existsSync: 2, mkdirSync: 1, renameSync: 1, unlinkSync: 1 },
    reason: '每 1024 个 order 才同步提交一次极小 SQLite 行的计划内例外，顺序必须同步；不在请求主路径读盘',
    owner: '观察事件循环预算后决定是否改预取/worker',
  },
  'transcript/detail-etag.ts': {
    sinks: { readdirSync: 1, statSync: 2 },
    reason: '供 worker、写路径、异步主路径对照或既有测试使用的同步 helper；生产请求主路径已走异步实现',
    owner: '对应模块 helper（不扩面重构）',
  },
  'transcript/file-meta.ts': {
    sinks: { statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'transcript/format.ts': {
    sinks: { closeSync: 1, openSync: 1, readSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'transcript/interactive-core.ts': {
    sinks: { readFileSync: 3, statSync: 2 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'transcript/line-index.ts': {
    sinks: { closeSync: 1, fstatSync: 1, openSync: 1, readSync: 1, statSync: 2 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'transcript/read.ts': {
    sinks: { fstatSync: 1, readFileSync: 1, readSync: 1, statSync: 1 },
    reason: 'worker 线程内的解析/读取/SQLite 访问，主线程不调用（主线程走异步端口或 worker 结果）',
    owner: 'worker 模块（不迁移到主线程）',
  },
  'usage/probe.ts': {
    sinks: { mkdirSync: 1 },
    reason: '按需 /usage/plan 探测在启动 CLI 前一次性创建探针目录',
    owner: '按需页面（usage 探测）',
  },
};

const BOUNDARY: Record<string, { reason: string; owner: string }> = {
  'config.ts#ensureConfigState': {
    reason: '配置内存快照首次冷加载（按需）；热请求命中 cachedConfigState，不重复读盘',
    owner: '配置缓存（启动/恢复与写锁路径仍允许同步）',
  },
  'config.ts#getToken': {
    reason: 'token 首次读取/生成后缓存（cachedToken）；后续鉴权/签名请求只读内存',
    owner: '启动/token 文件路径',
  },
  'agent/system-prompts.ts#bindingForSummary': {
    reason: 'summary/动态快照只读已有 binding 缓存；首次探测按需读文件（既有 GC 测试依赖外部写入后的探测）',
    owner: 'system-prompts 按需缓存后续异步化',
  },
  'agent/capabilities.ts#load': {
    reason: '能力缓存首次按需加载后常驻内存；升级迁移写回为 best-effort',
    owner: '按需缓存/能力预热',
  },
  'state/telemetry.ts#load': {
    reason: 'telemetry.json 首次按需加载后缓存；后续 hello 连接只读内存',
    owner: '状态缓存（recordTurn 写路径保留同步原子写）',
  },
  'claude/session-registry.ts#externalSessions': {
    reason: '外部会话注册表 400ms 短缓存扫描；缓存 miss 时同步读 registry/进程表',
    owner: '后续异步刷新（保留现有短缓存语义）',
  },
  'claude/session-registry.ts#externalSessionsState': {
    reason: '同 externalSessions，向 session-control 暴露读取失败语义（400ms 短缓存）',
    owner: '后续异步刷新（与 externalSessions 同批）',
  },
  'claude/background-jobs.ts#refreshBackgroundJobs': {
    reason: '刷新 jobs 快照给 session-control；缓存 miss/强制刷新时同步扫描',
    owner: '后续异步刷新（与 session-registry 同批）',
  },
  'read-model/model.ts#ensureLayout': {
    reason:
      '布局首次构建/配置变更时同步重建（配置变更为显式写动作，重建后命中缓存）；TTL 过期走异步 scheduleLayoutRebuild',
    owner: '后续布局异步重建（保留 configRevision 失效语义）',
  },
  'costs/tariffs/store.ts#persist': {
    reason: '价格快照落盘写路径（摘要首次预热/用户保存/watcher 重载时原子写 pricing.json）；摘要请求本身只读内存',
    owner: '价格写路径/watcher',
  },
};

const SYNC_APIS = new Set([
  'existsSync',
  'statSync',
  'lstatSync',
  'fstatSync',
  'readFileSync',
  'writeFileSync',
  'appendFileSync',
  'readdirSync',
  'mkdirSync',
  'mkdtempSync',
  'rmSync',
  'rmdirSync',
  'unlinkSync',
  'renameSync',
  'copyFileSync',
  'cpSync',
  'realpathSync',
  'openSync',
  'readSync',
  'writeSync',
  'writevSync',
  'closeSync',
  'accessSync',
  'chmodSync',
  'fchmodSync',
  'lchmodSync',
  'chownSync',
  'lchownSync',
  'truncateSync',
  'ftruncateSync',
  'readlinkSync',
  'symlinkSync',
  'linkSync',
  'fsyncSync',
  'fdatasyncSync',
  'utimesSync',
  'futimesSync',
  'opendirSync',
  'statfsSync',
  'globSync',
  'DatabaseSync',
  'execSync',
  'spawnSync',
  'execFileSync',
]);
const SYNC_MODULES = new Set(['node:fs', 'fs', 'node:child_process', 'child_process', 'node:sqlite', 'sqlite']);
const ARRAY_SYNC_METHODS = new Set([
  'map',
  'filter',
  'forEach',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flatMap',
  'reduce',
  'reduceRight',
  'sort',
  'toSorted',
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'bench' || entry.name === 'testdata') continue;
      out.push(...sourceFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('-test-harness.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

const files = sourceFiles(serverSrc);
const program = ts.createProgram(files, {
  allowJs: false,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  skipLibCheck: true,
  strict: true,
  types: [],
  baseUrl: serverSrc,
});
const checker = program.getTypeChecker();

interface Func {
  node: ts.Node;
  file: string;
  name: string;
  line: number;
  id: string;
  direct: Map<string, number>;
  calls: Set<Func>;
}

const funcs: Func[] = [];
const funcByNode = new Map<ts.Node, Func>();
const symbolToFuncs = new Map<ts.Symbol, Func[]>();

function rel(file: string): string {
  return path.relative(serverSrc, file).split(path.sep).join('/');
}

function resolveAlias(sym: ts.Symbol | undefined): ts.Symbol | null {
  if (!sym) return null;
  return sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
}

function importInfo(sym: ts.Symbol | undefined): { module: string; imported: string | null } | null {
  for (const decl of sym?.declarations ?? []) {
    if (!ts.isImportSpecifier(decl) && !ts.isImportClause(decl) && !ts.isNamespaceImport(decl)) continue;
    let node: ts.Node | undefined = decl;
    while (node && !ts.isImportDeclaration(node)) node = node.parent;
    if (!node || !ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    let imported: string | null = null;
    if (ts.isImportSpecifier(decl)) imported = decl.propertyName?.text ?? decl.name.text;
    else if (ts.isImportClause(decl)) imported = 'default';
    else imported = '*';
    return { module: node.moduleSpecifier.text, imported };
  }
  return null;
}

function isFsNamespace(expr: ts.Expression): boolean {
  if (!ts.isIdentifier(expr)) return false;
  const info = importInfo(checker.getSymbolAtLocation(expr));
  return Boolean(info && SYNC_MODULES.has(info.module) && (info.imported === 'default' || info.imported === '*'));
}

function syncCalleeName(node: ts.CallExpression | ts.NewExpression): string | null {
  const expr = node.expression;
  if (ts.isIdentifier(expr)) {
    const info = importInfo(checker.getSymbolAtLocation(expr));
    if (!info || !SYNC_MODULES.has(info.module)) return null;
    const name = info.imported ?? expr.text;
    return SYNC_APIS.has(name) ? name : null;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const name = expr.name.text;
    if (!SYNC_APIS.has(name)) return null;
    if (isFsNamespace(expr.expression)) return name;
    if (ts.isIdentifier(expr.expression)) {
      const info = importInfo(checker.getSymbolAtLocation(expr.expression));
      if (info && SYNC_MODULES.has(info.module) && info.imported === '*') return name;
    }
  }
  return null;
}

function lineOf(node: ts.Node): number {
  const sf = node.getSourceFile();
  return sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

function record(node: ts.Node, file: string, name: string): void {
  let sym: ts.Symbol | undefined;
  if (ts.isFunctionDeclaration(node) && node.name) sym = checker.getSymbolAtLocation(node.name);
  else if (ts.isMethodDeclaration(node)) sym = checker.getSymbolAtLocation(node.name);
  else if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
    sym = checker.getSymbolAtLocation(node.parent.name);
  } else if (ts.isPropertyAssignment(node.parent)) {
    sym = checker.getSymbolAtLocation(node.parent.name);
  }
  const line = lineOf(node);
  const id = `${rel(file)}#${name}${name.startsWith('<') ? `@${line}` : ''}`;
  const rec: Func = {
    node,
    file: rel(file),
    name,
    line,
    id,
    direct: new Map(),
    calls: new Set(),
  };
  funcs.push(rec);
  funcByNode.set(node, rec);
  const resolved = resolveAlias(sym);
  if (resolved) {
    const list = symbolToFuncs.get(resolved) ?? [];
    list.push(rec);
    symbolToFuncs.set(resolved, list);
  }
}

function routeLabel(node: ts.Node): string | null {
  let child: ts.Node = node;
  let current: ts.Node | undefined = node.parent;
  for (let depth = 0; depth < 4 && current && ts.isCallExpression(current); depth += 1) {
    const args = current.arguments;
    if (args[args.length - 1] !== child) return null;
    const callee = current.expression;
    const first = args[0];
    if (
      ts.isPropertyAccessExpression(callee) &&
      ['get', 'post', 'put', 'patch', 'delete', 'use'].includes(callee.name.text) &&
      /router$/i.test(callee.expression.getText()) &&
      first &&
      ts.isStringLiteral(first)
    ) {
      return `${callee.name.text.toUpperCase()} ${first.text}`;
    }
    child = current;
    current = current.parent;
  }
  return null;
}

function collect(node: ts.Node, file: string): void {
  if (ts.isFunctionDeclaration(node) && node.body) {
    record(node, file, node.name?.text ?? '<fn>');
  } else if (ts.isMethodDeclaration(node) && node.body) {
    record(node, file, node.name.getText());
  } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const p = node.parent;
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) record(node, file, p.name.text);
    else if (ts.isPropertyAssignment(p)) record(node, file, p.name.getText());
    else record(node, file, routeLabel(node) ?? '<fn>');
  }
  ts.forEachChild(node, (child) => collect(child, file));
}

for (const sf of program.getSourceFiles()) {
  if (sf.isDeclarationFile || !sf.fileName.startsWith(serverSrc + path.sep)) continue;
  collect(sf, sf.fileName);
}

function enclosingFunc(node: ts.Node): Func | null {
  let current: ts.Node | undefined = node;
  while (current) {
    const found = funcByNode.get(current);
    if (found) return found;
    current = current.parent;
  }
  return null;
}

const topLevelSinks: Array<{ file: string; api: string }> = [];

function functionTargets(arg: ts.Expression): Func | null {
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return funcByNode.get(arg) ?? null;
  if (ts.isIdentifier(arg)) {
    const sym = checker.getSymbolAtLocation(arg);
    const resolved = resolveAlias(sym);
    if (resolved) return (symbolToFuncs.get(resolved) ?? [])[0] ?? null;
  }
  return null;
}

for (const sf of program.getSourceFiles()) {
  if (sf.isDeclarationFile || !sf.fileName.startsWith(serverSrc + path.sep)) continue;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const sinkName = syncCalleeName(node);
      const encl = enclosingFunc(node);
      if (sinkName) {
        if (encl) encl.direct.set(sinkName, (encl.direct.get(sinkName) ?? 0) + 1);
        else topLevelSinks.push({ file: rel(sf.fileName), api: sinkName });
      }
      if (encl) {
        let targets: Func[] = [];
        const sig = checker.getResolvedSignature(node);
        const decl = sig?.declaration;
        if (decl) {
          const found = funcByNode.get(decl) ?? (decl.parent ? funcByNode.get(decl.parent) : undefined);
          if (found) targets = [found];
        }
        if (targets.length === 0) {
          const expr = node.expression;
          let sym: ts.Symbol | undefined;
          if (ts.isIdentifier(expr)) sym = checker.getSymbolAtLocation(expr);
          else if (ts.isPropertyAccessExpression(expr)) sym = checker.getSymbolAtLocation(expr.name);
          const resolved = resolveAlias(sym);
          if (resolved) targets = symbolToFuncs.get(resolved) ?? [];
        }
        for (const target of targets) if (target !== encl) encl.calls.add(target);

        // Array helpers and Promise executors invoke their callback synchronously.
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const syncCallback =
            ts.isPropertyAccessExpression(callee) &&
            (ARRAY_SYNC_METHODS.has(callee.name.text) ||
              (callee.name.text === 'from' &&
                ts.isIdentifier(callee.expression) &&
                callee.expression.text === 'Array'));
          if (syncCallback) {
            for (const arg of node.arguments) {
              const cb = functionTargets(arg);
              if (cb && cb !== encl) encl.calls.add(cb);
            }
          }
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'Promise') {
          for (const arg of node.arguments ?? []) {
            if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
              const cb = funcByNode.get(arg);
              if (cb && cb !== encl) encl.calls.add(cb);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function isBoundary(id: string): boolean {
  return Object.hasOwn(BOUNDARY, id);
}

const effective = new Set<Func>();
for (const f of funcs) {
  if (!isBoundary(f.id) && f.direct.size > 0) effective.add(f);
}
let changed = true;
while (changed) {
  changed = false;
  for (const f of funcs) {
    if (isBoundary(f.id) || effective.has(f)) continue;
    for (const target of f.calls) {
      if (effective.has(target)) {
        effective.add(f);
        break;
      }
    }
  }
}

function actualSinkCensus(): Record<string, Record<string, number>> {
  const byFile: Record<string, Record<string, number>> = {};
  const add = (file: string, api: string): void => {
    byFile[file] ??= {};
    byFile[file][api] = (byFile[file][api] ?? 0) + 1;
  };
  for (const f of funcs) for (const [api, count] of f.direct) for (let i = 0; i < count; i += 1) add(f.file, api);
  for (const sink of topLevelSinks) add(sink.file, sink.api);
  const sorted: Record<string, Record<string, number>> = {};
  for (const file of Object.keys(byFile).sort()) {
    sorted[file] = {};
    for (const api of Object.keys(byFile[file]).sort()) sorted[file][api] = byFile[file][api];
  }
  return sorted;
}

function expectedSinkCensus(): Record<string, Record<string, number>> {
  const sorted: Record<string, Record<string, number>> = {};
  for (const file of Object.keys(REVIEWED_SINKS).sort()) {
    const entry = REVIEWED_SINKS[file];
    sorted[file] = {};
    for (const api of Object.keys(entry.sinks).sort()) sorted[file][api] = entry.sinks[api];
  }
  return sorted;
}

test('direct synchronous fs/SQLite/process sink census matches the reviewed allowlist', () => {
  for (const [file, entry] of Object.entries(REVIEWED_SINKS)) {
    assert.ok(Object.keys(entry.sinks).length > 0, `${file}: empty sink exemption`);
    assert.ok(entry.reason.trim().length > 0, `${file}: missing reason`);
    assert.ok(entry.owner.trim().length > 0, `${file}: missing owner`);
  }
  assert.deepEqual(actualSinkCensus(), expectedSinkCensus());
});

test('reviewed boundary helpers stay explicit and exist', () => {
  for (const [id, entry] of Object.entries(BOUNDARY)) {
    assert.ok(
      funcs.some((f) => f.id === id),
      `reviewed boundary function is missing from code: ${id}`,
    );
    assert.ok(entry.reason.trim().length > 0, `${id}: missing boundary reason`);
    assert.ok(entry.owner.trim().length > 0, `${id}: missing boundary owner`);
  }
});

const HOT_IDS = [
  'agent/session-control.ts#guardSync',
  'agent/session-control.ts#guardSyncClaude',
  'agent/session-control.ts#guardSyncCodex',
  'agent/session-control.ts#current',
  'agent/session-control.ts#pollCodex',
  'agent/session-control.ts#refreshExternal',
  'agent/session-control.ts#refreshClaudeOccupancy',
  'agent/session-control.ts#refreshCodexOccupancy',
  'agent/session-control.ts#assertWritable',
  'agent/session-control.ts#controlAction',
  'agent/session-control.ts#onJobsSnapshot',
  'agent/session-control.ts#tailPollTick',
  'agent/session-control.ts#unknownTimerTick',
  'agent/session-control.ts#forkDebounceTick',
  'read-model/index.ts#reconcile',
  'read-model/index.ts#reconcileTick',
  'read-model/index.ts#configRefreshTick',
  'read-model/index.ts#configRefreshApplied',
  'read-model/model.ts#layoutTtlTick',
  'server-boot.ts#controlPollTick',
  'server-boot.ts#jobsPollTick',
  'server-boot.ts#refreshLocksAndPoll',
  'server-boot.ts#pollCodexAfterLocksChanged',
  'server-boot.ts#refreshPublishedJobsSnapshot',
  'server-boot.ts#scheduleWriterLocksRefresh',
  'server-boot.ts#scheduleJobsWatcherRefresh',
  'http/auth.ts#authenticate',
  'http/auth.ts#checkHttpAccess',
  'http/auth.ts#checkUpgrade',
  'ws/hub.ts#onConnection',
  'ws/hub.ts#notifySessionsChanged',
  'ws/hub.ts#pushWatchedTails',
  'ws/hub.ts#scheduleWatchFetch',
  'transcript/dynamic-snapshot.ts#captureDynamicSnapshot',
  'transcript/dynamic-snapshot.ts#captureDynamicSnapshotWithOrder',
  'costs/index.ts#getCostSummary',
  'costs/index.ts#getCostStatus',
  'read-model/index.ts#notifySessionsChanged',
  'read-model/index.ts#refreshVisibility',
  'read-model/index.ts#modelTailVersion',
  'read-model/index.ts#readModelTail',
  'read-model/index.ts#ensureModelTail',
  'read-model/index.ts#captureSessionContentOrder',
  'read-model/model.ts#knownProjectPaths',
  'read-model/model.ts#knownProjectPathsForBackend',
  'read-model/model.ts#listProjectsAsync',
  'state/unread-tail.ts#noteTurnEndUnread',
  'state/unread-tail.ts#currentReleaseOrder',
];
const HOT_ROUTE_LABELS = [
  'GET /health',
  'GET /sessions',
  'POST /sessions/changes',
  'GET /sessions/:id',
  'POST /sessions/:id/pin',
  'GET /costs/summary',
  'GET /files',
  'GET /projects',
  'GET /search/sessions',
];

function leakChains(root: Func): string[] {
  const chains: string[] = [];
  const parent = new Map<Func, Func | null>([[root, null]]);
  const stack: Func[] = [root];
  const seenTargets = new Set<Func>();
  if (effective.has(root)) chains.push(`${root.id} (root itself has direct sync sink)`);
  while (stack.length > 0) {
    const current = stack.pop() as Func;
    for (const target of current.calls) {
      if (isBoundary(target.id)) continue;
      if (effective.has(target) && !seenTargets.has(target)) {
        seenTargets.add(target);
        const path: string[] = [target.id];
        let cursor: Func | null = current;
        while (cursor) {
          path.push(cursor.id);
          cursor = parent.get(cursor) ?? null;
        }
        chains.push(path.reverse().join(' -> '));
      }
      if (!parent.has(target)) {
        parent.set(target, current);
        stack.push(target);
      }
    }
  }
  return chains;
}

test('hot request and broadcast roots have no reachable synchronous fs/SQLite/process sinks', () => {
  const roots = new Set<Func>();
  for (const id of HOT_IDS) {
    const matches = funcs.filter((f) => f.id === id);
    assert.ok(matches.length > 0, `hot root is missing from code: ${id}`);
    for (const f of matches) roots.add(f);
  }
  for (const label of HOT_ROUTE_LABELS) {
    const matches = funcs.filter((f) => f.name === label);
    assert.ok(matches.length > 0, `hot route is missing from code (route label detection?): ${label}`);
    for (const f of matches) roots.add(f);
  }
  const violations: string[] = [];
  for (const root of roots) {
    for (const chain of leakChains(root)) violations.push(`${root.id}: ${chain}`);
  }
  assert.deepEqual(violations, [], `hot roots reach synchronous sinks:\n${violations.join('\n')}`);
});

test('costs main thread has no SQLite reader and no main-thread parse fallback', () => {
  const costsMain = fs.readFileSync(path.join(serverSrc, 'costs/index.ts'), 'utf8');
  assert.equal(/\bDatabaseSync\b/.test(costsMain), false, 'costs/index.ts must not use DatabaseSync');
  assert.equal(/\bopenReader\b/.test(costsMain), false, 'costs/index.ts must not open a SQLite reader');
  assert.equal(/from\s+['"]\.\/store\/read/.test(costsMain), false, 'costs/index.ts must not import store/read');
  const parseFileCalls: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (/\.parseFile\s*\(/.test(text)) parseFileCalls.push(rel(file));
  }
  assert.deepEqual(parseFileCalls, [], 'source parseFile fallback calls must run only in the parse worker');
});
