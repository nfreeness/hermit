import path from 'node:path';
import { EFFORT_LEVELS } from '@hermit/protocol';
import type { Harness } from '../agent/registry.js';
import { registerHarness } from '../agent/registry.js';
import { startClaudeRun } from '../agent/claude-runner.js';
import { executableMissReason, resolveExecutable } from '../process/executable.js';
import { warmCapabilities } from './capabilities.js';
import { sessionScan, sessionsRootReadable } from './parser.js';
import { currentIndexedFile, requestSessionProbe } from '../read-model/session-index.js';
import { CLAUDE_READ_MODEL } from './read-model-profile.js';
import { claudeTranscript } from './store.js';
import { getSubagent, listSubagents } from './subagents.js';

/**
 * Claude Code as one harness behind the registry.
 *
 * Everything Claude-specific stays in this directory: the runner owns the SDK,
 * the store owns the jsonl projection, and this file only states how the two
 * join the shared contract.
 */
const claudeHarness: Harness = {
  backend: 'claude-code',
  // Append-only jsonl the CLI owns; the title arrives as a `custom-title` or
  // `ai-title` row, so only those appended line types need a full reparse.
  readModel: CLAUDE_READ_MODEL,
  // Claude Code 是产品的基线。这里只列有入口开关的能力：读侧投影、模型/
  // 命令列表与提问卡这类按事件渲染的行为不需要能力位，也不在这里声明。
  // 每项的消费点与实现入口见 `agent/feature-contract.ts`。
  features: [
    'goal',
    'compact',
    'fork',
    'editResend',
    'rename',
    'delete',
    'archive',
    'relocate',
    // AskUserQuestion 的「Chat about this」会把已选答案写进拒绝消息；
    // 这是提问卡里唯一带回答案的拒绝路径。
    'questionChat',
    'sideQuestion',
    'extensions',
  ],
  // The CLI's own preset and "send no system prompt"; the default is the first.
  builtinPrompts: [
    { id: 'claude_code', kind: 'preset' },
    { id: 'none', kind: 'none' },
  ],
  // The SDK accepts a caller-chosen UUID when starting a new conversation.
  presetSessionId: true,
  startRun: startClaudeRun,
  // The CLI reads the sigil from the message itself: only a line-start `/name`
  // expands, and only the first skill does. `@path` is expanded into content by
  // the CLI, and session snapshots ride a separate user text block.
  input: {
    command: 'leading-slash',
    skill: { sigil: '/', leadingOnly: true, multiple: 'first', fidelity: 'text-token' },
    file: { reference: 'at-path', injectsContent: true, spaces: 'quoted' },
    session: { injection: 'prompt-context', channel: 'user-text' },
  },
  // The SDK ships its own CLI, so no override means the build can run. An
  // explicit CLAUDE_BIN must exist, because the runner hands it to the SDK
  // as-is.
  availability() {
    const override = process.env.CLAUDE_BIN;
    if (!override) return { available: true };
    return resolveExecutable('claude', override)
      ? { available: true }
      : { available: false, reason: executableMissReason('CLAUDE_BIN', override) };
  },
  // The SDK and its settings files only know these five.
  effortLevels: EFFORT_LEVELS,
  warmCapabilities: (cwd) => warmCapabilities(cwd),
  transcript: claudeTranscript,
  scan() {
    if (!sessionsRootReadable()) {
      return { files: [], candidates: [], unreadableDirs: new Set<string>(), readable: false };
    }
    const scan = sessionScan();
    return { files: scan.files, candidates: scan.allFiles, unreadableDirs: scan.unreadableDirs, readable: true };
  },
  rootReadable: sessionsRootReadable,
  // Backend-local file lookup reads the shared transcript index only; a miss
  // schedules an async targeted probe and never walks the corpus on the main
  // thread.
  hasSession: (id) => {
    if (currentIndexedFile(id, 'claude-code')) return true;
    if (id) void requestSessionProbe(id, 'claude-code', { reason: 'has-session', throttle: true });
    return false;
  },
  transcriptFile: (id) => {
    const indexed = currentIndexedFile(id, 'claude-code');
    if (indexed) return indexed.file;
    if (id) void requestSessionProbe(id, 'claude-code', { reason: 'transcript-file', throttle: true });
    return null;
  },
  // The one subagent implementation the product started with: each agent is
  // an `agent-*.jsonl` under the session's `subagents/` directory, and its
  // status is reconstructed from the parent transcript plus that file. The
  // provider is the same code the API used before, now behind the shared
  // contract so a second harness can supply its own reader.
  subagents: {
    list: (sessionId, context = {}) => listSubagents(sessionId, context.ownerStartedAt ?? null, context.liveAgentIds),
    detail: (sessionId, agentId, context = {}) =>
      getSubagent(sessionId, agentId, context.ownerStartedAt ?? null, context.liveAgentIds),
    // `<project>/<sessionId>/subagents/agent-*.jsonl`: the directory above
    // `subagents` is the parent session, so the watcher can route a child
    // write without matching the layout itself.
    ownerOf: (_threadId, file) => {
      if (!file) return null;
      const parts = file.split(path.sep).filter(Boolean);
      const index = parts.indexOf('subagents');
      if (index < 2) return null;
      return parts[index - 1] || null;
    },
  },
};

registerHarness(claudeHarness);
