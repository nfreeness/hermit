import type { Harness } from '../agent/registry.js';
import { registerHarness } from '../agent/registry.js';
// Registers the runtime's skill/command inventory source as a side effect.
import './inventory.js';
import { startCodexRun } from './driver/runner.js';
import { readCodexGoal } from './driver/thread-ops.js';
import { warmCodexCapabilities } from './driver/warm.js';
import { codexAvailability } from './binary.js';
import { codexRead } from './read.js';
import { CODEX_READ_MODEL } from './read-model-profile.js';
import { codexSubagents } from './subagents.js';

/**
 * The Codex runtime as one harness behind the registry.
 *
 * Starting a turn lives in `driver/`; reading its conversations lives in the
 * read side. This module only joins the two so the registry has one entry and
 * the rest of the server never imports a backend module directly.
 */

export const codexHarness: Harness = {
  backend: 'codex',
  // The rollout is a JSON-lines log; it records no title, so the first real
  // user message is the only title source. The runtime publishes no process
  // registry, and continuity is the adapter's `thread/resume` RPC.
  readModel: CODEX_READ_MODEL,
  // 只声明有入口开关、且这个运行时真正接上的能力；声明与实现的对应关系见
  // `agent/feature-contract.ts`。分叉走 `thread/fork`，压缩走
  // `thread/compact/start`，目标走 `thread/goal/set` 与 `thread/goal/clear`；
  // 改名与删除走持有该 thread 的执行连接；编辑重发走 `thread/revert`（按回合
  // 截断，没有消息级 resume）；子代理、token、上下文用量等读侧形状按数据
  // 渲染，不占能力位。计划批准不声明 `planApproval`（运行时没有
  // ExitPlanMode 卡），另以 `planHandoff` 声明客户端交接：批准后客户端调用
  // `thread/prepareApprovedPlan` 取回提示词并作为普通一轮发送。侧问与提问
  // 讨论等入口没有对应实现，也不在这里声明。
  features: ['planHandoff', 'compact', 'fork', 'goal', 'editResend', 'rename', 'delete', 'archive', 'extensions'],
  // The goal lives in the runtime and starts its own turns; the run that sets
  // it stays alive as their owner, and the client resumes it from the runtime.
  goalControl: 'native',
  // A refreshed page asks the runtime what goal it holds. This is a plain
  // read on the shared operations connection, never a run or a thread load.
  readGoal: (sessionId) => readCodexGoal(sessionId),
  // No preset of Claude's name exists here: the only builtin is the runtime's
  // own instructions, which the driver sends by passing no instructions.
  builtinPrompts: [{ id: 'runtime_default', kind: 'none' }],
  startRun: startCodexRun,
  // Skills are native items: the adapter sends `{type:'skill',name,path}` and
  // several ride one turn. `$name` is the runtime's own fallback sigil, honored
  // only here. A file mention is a path hint — the model reads it with a tool,
  // so the CLI cannot inline content. Session snapshots have no prompt hook
  // and ride the user text as a bounded context block.
  input: {
    command: 'leading-slash',
    skill: { sigil: '$', leadingOnly: false, multiple: 'all', fidelity: 'native-item' },
    file: { reference: 'at-path', injectsContent: false, spaces: 'quoted' },
    session: { injection: 'prompt-context', channel: 'user-text' },
    nativeAliases: ['$'],
  },
  warmCapabilities: (cwd) => warmCodexCapabilities(cwd),
  ...codexRead,
  subagents: codexSubagents,
  availability: codexAvailability,
  // Plan mode rides the runtime's experimental collaboration mode; the run
  // boundary refuses any mode not listed here. `auto` is deliberately absent:
  // this runtime has no classifier, so offering it would run with `default`
  // semantics under a label that means something else.
  permissionModes: ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'],
};

registerHarness(codexHarness);
