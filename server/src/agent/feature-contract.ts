import type { AgentBackend, BackendFeature } from '@hermit/protocol';

/**
 * 一个能力位的消费点与实现入口。
 *
 * 能力位不是描述性清单：`BACKEND_FEATURES` 里的每一项都必须有一个地方
 * 读取它来决定入口，并且声明它的后端必须真的能完成这件事。本表是二者的
 * 白名单，`feature-contract.test.ts` 会核对源文件里仍留有对应标记。
 *
 * 标记故意用源码里的稳定片段而不是行号：改实现时行号会漂，入口名和协议
 * 方法名不会。确实无法静态判断的行为（例如运行时自己的语义）只登记到
 * 文件与入口，具体行为由各后端自己的测试覆盖。
 */
export interface ContractEntry {
  /** 相对仓库根目录的源文件。 */
  file: string;
  /** 该文件里必须仍然存在的稳定片段。 */
  marker: string;
}

interface FeatureContract {
  /** 读取这个能力位、决定入口是否出现的代码。 */
  consumer: ContractEntry;
  /** 各后端自己的实现入口；没声明的后端不应出现。 */
  implementations: Partial<Record<AgentBackend, ContractEntry>>;
  /**
   * 与后端无关的实现（例如归档是 Hermit 的应用状态）。声明了该能力的
   * 后端共用这一份实现。
   */
  shared?: ContractEntry;
}

export const FEATURE_CONTRACT: Record<BackendFeature, FeatureContract> = {
  planHandoff: {
    consumer: {
      file: 'web/src/utils/planHandoff.ts',
      marker: "supportsFeature(gate.backends, gate.backend, 'planHandoff')",
    },
    implementations: {
      codex: { file: 'server/src/codex/driver/thread-ops.ts', marker: "'thread/prepareApprovedPlan'" },
    },
  },
  goal: {
    consumer: { file: 'server/src/agent/input.ts', marker: 'supportsFeature(backend, command.requires)' },
    implementations: {
      'claude-code': { file: 'server/src/agent/claude-runner.ts', marker: "'active_goal'" },
      codex: { file: 'server/src/codex/driver/runner.ts', marker: "'thread/goal/set'" },
    },
  },
  compact: {
    consumer: { file: 'server/src/agent/input.ts', marker: 'supportsFeature(backend, command.requires)' },
    implementations: {
      'claude-code': { file: 'server/src/agent/claude-runner.ts', marker: 'compact_result' },
      codex: { file: 'server/src/codex/driver/runner.ts', marker: "'thread/compact/start'" },
    },
  },
  fork: {
    consumer: {
      file: 'web/src/components/SessionMenu.tsx',
      marker: "supportsFeature(backends, session.backend, 'fork')",
    },
    implementations: {
      'claude-code': { file: 'server/src/claude/session-actions.ts', marker: 'forkSession(' },
      codex: { file: 'server/src/codex/driver/thread-ops.ts', marker: "'thread/fork'" },
    },
  },
  editResend: {
    consumer: { file: 'server/src/agent/run-manager.ts', marker: "supportsFeature(backend, 'editResend')" },
    implementations: {
      'claude-code': { file: 'server/src/agent/claude-runner.ts', marker: 'resumeSessionAt' },
      codex: { file: 'server/src/codex/driver/runner.ts', marker: "'thread/revert'" },
    },
  },
  rename: {
    consumer: {
      file: 'web/src/components/SessionMenu.tsx',
      marker: "supportsFeature(backends, session.backend, 'rename')",
    },
    implementations: {
      'claude-code': { file: 'server/src/claude/session-actions.ts', marker: 'renameSession(' },
      codex: { file: 'server/src/codex/driver/thread-ops.ts', marker: "'thread/name/set'" },
    },
  },
  delete: {
    consumer: {
      file: 'web/src/components/SessionMenu.tsx',
      marker: "supportsFeature(backends, session.backend, 'delete')",
    },
    implementations: {
      'claude-code': { file: 'server/src/claude/session-actions.ts', marker: 'deleteSession(' },
      codex: { file: 'server/src/codex/driver/thread-ops.ts', marker: "'thread/delete'" },
    },
  },
  relocate: {
    consumer: {
      file: 'web/src/components/SessionMenu.tsx',
      marker: "supportsFeature(backends, session.backend, 'relocate')",
    },
    implementations: {
      'claude-code': { file: 'server/src/claude/session-actions.ts', marker: 'setCwd(' },
    },
  },
  archive: {
    consumer: {
      file: 'web/src/components/SessionMenu.tsx',
      marker: "supportsFeature(backends, session.backend, 'archive')",
    },
    implementations: {},
    // 归档是 Hermit 自己的会话状态，两个后端走同一份 app-state 写入。
    shared: { file: 'server/src/http/api.ts', marker: 'setArchived(' },
  },
  questionChat: {
    consumer: { file: 'web/src/utils/backend.ts', marker: "supportsFeature(backends, backend, 'questionChat')" },
    implementations: {
      'claude-code': { file: 'server/src/agent/claude-runner.ts', marker: "kind === 'chat'" },
    },
  },
  sideQuestion: {
    consumer: { file: 'server/src/ws/hub.ts', marker: "supportsFeature(sideBackend, 'sideQuestion')" },
    implementations: {
      'claude-code': { file: 'server/src/agent/side-question.ts', marker: 'SideQuestionManager' },
    },
  },
  extensions: {
    consumer: { file: 'web/src/components/extensions/ExtensionsView.tsx', marker: "features.includes('extensions')" },
    implementations: {
      'claude-code': { file: 'server/src/claude/extensions-provider.ts', marker: "id: 'claude-code'" },
      codex: { file: 'server/src/codex/extensions.ts', marker: "id: 'codex'" },
    },
  },
};
