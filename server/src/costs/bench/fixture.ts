/**
 * Deterministic synthetic Claude Code corpus for cost benchmarks.
 *
 * It writes only the shapes the adapter consumes: project folders, main
 * transcripts, subagent transcripts, forks with copied message ids, cost-state
 * buckets, titles, unpriced models and in-flight rows. It never reads or
 * modifies a real transcript.
 *
 * The generator is deterministic for a given `seed` and `now`; the only
 * non-determinism is filesystem metadata the caller asks for explicitly.
 */
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

export interface FixtureOptions {
  /** Becomes `CLAUDE_CONFIG_DIR`; must be empty or absent. */
  outDir: string;
  targetBytes: number;
  seed?: number;
  now?: Date;
  /** One large transcript used for append measurements. */
  activeBytes?: number;
  forkRate?: number;
  subagentRate?: number;
  projectCount?: number;
}

export interface FixtureSummary {
  outDir: string;
  projectsDir: string;
  seed: number;
  targetBytes: number;
  bytes: number;
  files: number;
  sessions: number;
  events: number;
  /** Absolute path of the large transcript, or null when none was written. */
  activeFile: string | null;
  generatedAt: string;
}

interface SessionPlan {
  kind: 'main' | 'subagent';
  projectDir: string;
  projectPath: string;
  sessionId: string;
  startMs: number;
  events: number;
  /** Main active sessions stop once the file reaches this size. */
  maxBytes: number | null;
  active: boolean;
  title: boolean;
  unknown: boolean;
  synthetic: boolean;
  costStateEvery: number;
  /** Milliseconds between events; active transcripts use a tighter cadence. */
  stepMs?: number;
  /** Use `stepMs` exactly instead of a random step up to it. */
  fixedStep?: boolean;
  /** Pad rows to the bytes-per-event density of a real transcript. */
  dense?: boolean;
}

interface SessionResult {
  file: string;
  bytes: number;
  events: number;
  mtimeMs: number;
}

type Row = Record<string, unknown>;

const MODELS = ['claude-sonnet-4-5', 'claude-haiku-4-5', 'deepseek-v4.1-flash', 'unknown-model-x'] as const;
const TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'WebFetch'] as const;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function int(rand: () => number, min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

function pick<T>(rand: () => number, values: readonly T[]): T {
  const value = values[Math.floor(rand() * values.length)];
  if (value === undefined) throw new Error('cannot pick from an empty list');
  return value;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function usage(rand: () => number, scale = 1): Record<string, unknown> {
  const input = int(rand, 100, 4_000) * scale;
  const output = int(rand, 20, 1_200) * scale;
  const cacheRead = int(rand, 0, 20_000) * scale;
  const cacheWrite = int(rand, 0, 4_000) * scale;
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    cache_creation: {
      ephemeral_5m_input_tokens: cacheWrite,
      ephemeral_1h_input_tokens: 0,
    },
  };
}

function userRow(uuid: string, timestamp: string, text: string, cwd: string): Row {
  return {
    type: 'user',
    uuid,
    timestamp,
    cwd,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function toolResultRow(uuid: string, timestamp: string, text: string, cwd: string): Row {
  return {
    type: 'user',
    uuid,
    timestamp,
    cwd,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `tool-${uuid}`, content: text }],
    },
  };
}

function assistantRow(
  uuid: string,
  messageId: string,
  timestamp: string,
  model: string,
  tokenUsage: Record<string, unknown>,
  tools: readonly string[],
  text: string,
  cwd: string,
): Row {
  return {
    type: 'assistant',
    uuid,
    timestamp,
    cwd,
    message: {
      id: messageId,
      model,
      usage: tokenUsage,
      content: [
        ...tools.map((name) => ({ type: 'tool_use', id: `tool-${uuid}-${name}`, name, input: {} })),
        ...(text ? [{ type: 'text', text }] : []),
      ],
    },
  };
}

function costStateRow(
  startMs: number,
  totalUsd: number,
  models: Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>,
): Row {
  const modelUsage: Record<string, unknown> = {};
  const share = models.size > 0 ? totalUsd / models.size : 0;
  for (const [model, tokens] of models) {
    modelUsage[model] = {
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cacheReadInputTokens: tokens.cacheRead,
      cacheCreationInputTokens: tokens.cacheWrite,
      cacheCreationEphemeral1hInputTokens: 0,
      costUSD: share,
    };
  }
  return { type: 'cost-state', startTime: startMs, totalCostUSD: totalUsd, modelUsage };
}

function writeSession(plan: SessionPlan, rand: () => number, nowMs: number): SessionResult {
  const file =
    plan.kind === 'subagent'
      ? path.join(plan.projectDir, plan.sessionId, 'subagents', 'agent-1.jsonl')
      : path.join(plan.projectDir, `${plan.sessionId}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });

  const fd = openSync(file, 'w');
  let buffer = '';
  let bufferedBytes = 0;
  let events = 0;
  let costUsd = 0;
  const modelTokens = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();

  const flush = (): void => {
    if (!buffer) return;
    writeSync(fd, buffer);
    buffer = '';
  };

  const emit = (row: Row): void => {
    const line = `${JSON.stringify(row)}\n`;
    buffer += line;
    bufferedBytes += Buffer.byteLength(line);
    if (buffer.length >= 1 << 20) flush();
  };

  const emitCostState = (): void => {
    if (modelTokens.size === 0) return;
    costUsd += 0.001;
    emit(costStateRow(plan.startMs, costUsd, modelTokens));
  };

  const recordUsage = (model: string, tokens: Record<string, unknown>): void => {
    const current = modelTokens.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    current.input += Number(tokens.input_tokens ?? 0);
    current.output += Number(tokens.output_tokens ?? 0);
    current.cacheRead += Number(tokens.cache_read_input_tokens ?? 0);
    current.cacheWrite += Number(tokens.cache_creation_input_tokens ?? 0);
    modelTokens.set(model, current);
  };

  const started = plan.startMs;
  const step = plan.stepMs ?? (plan.active ? 200 : 1_000);
  let clock = started;
  let counter = 0;
  let rowIndex = 0;

  const nextUuid = (prefix: string): string => `${plan.sessionId}-${prefix}-${counter++}`;
  const nextMessageId = (): string => `msg_${plan.sessionId}_${rowIndex++}`;
  // A plan may start close to `now`; never write a row after the fixture's
  // clock, or a summary taken at `now` would exclude rows the rollup counts.
  const stamp = (ms: number): string => iso(Math.min(ms, nowMs));

  if (plan.kind === 'main') {
    emit(userRow(nextUuid('u'), stamp(clock), 'synthetic benchmark session', plan.projectPath));
    events += 1;
  } else {
    emit(userRow(nextUuid('u'), stamp(clock), 'synthetic subagent task', plan.projectPath));
    events += 1;
  }

  if (plan.title) {
    emit(
      rand() < 0.5
        ? { type: 'custom-title', customTitle: `合成会话 ${plan.sessionId}` }
        : { type: 'ai-title', aiTitle: `合成会话 ${plan.sessionId}` },
    );
  }

  for (let index = 0; index < plan.events; index += 1) {
    if (plan.maxBytes !== null && bufferedBytes >= plan.maxBytes) break;
    clock += plan.fixedStep ? step : int(rand, 100, step);
    const model = plan.unknown && index === Math.floor(plan.events / 2) ? 'unknown-model-x' : pick(rand, MODELS);

    if (rand() < 0.35) {
      const padding = plan.active
        ? int(rand, 2_000, 12_000)
        : plan.dense
          ? int(rand, 8_000, 24_000)
          : int(rand, 100, 800);
      emit(toolResultRow(nextUuid('t'), stamp(clock), 'x'.repeat(padding), plan.projectPath));
    }

    const tokens = usage(rand, plan.active ? int(rand, 1, 4) : 1);
    recordUsage(model, tokens);
    const tools = rand() < 0.45 ? [pick(rand, TOOLS)] : [];
    const padding = plan.active ? int(rand, 400, 2_000) : plan.dense ? int(rand, 4_000, 12_000) : int(rand, 0, 80);
    emit(
      assistantRow(
        nextUuid('a'),
        nextMessageId(),
        stamp(clock),
        model,
        tokens,
        tools,
        'x'.repeat(padding),
        plan.projectPath,
      ),
    );
    events += 1;

    if (plan.kind === 'main' && plan.costStateEvery > 0 && index > 0 && index % plan.costStateEvery === 0) {
      emitCostState();
    }
  }

  if (plan.kind === 'main') {
    if (plan.synthetic) {
      emit(assistantRow(nextUuid('a'), nextMessageId(), stamp(clock), '<synthetic>', {}, [], '', plan.projectPath));
      events += 1;
    }
    emitCostState();
    // Rows after the last cost-state are in flight: priced from the table, not
    // covered by the provider's authoritative bucket.
    for (let index = 0; index < 2; index += 1) {
      clock += int(rand, 100, 2_000);
      const tokens = usage(rand);
      emit(
        assistantRow(
          nextUuid('a'),
          nextMessageId(),
          stamp(clock),
          'claude-haiku-4-5',
          tokens,
          [],
          '',
          plan.projectPath,
        ),
      );
      events += 1;
    }
  }

  flush();
  closeSync(fd);

  const mtimeMs = plan.active
    ? nowMs
    : Math.min(plan.startMs + Math.max(1, Math.round((clock - started) / 1000)) * 1000, nowMs);
  const at = new Date(mtimeMs);
  utimesSync(file, at, at);
  return { file, bytes: statSync(file).size, events, mtimeMs };
}

function projectName(index: number): string {
  return `-repo-project-${index}`;
}

function projectPath(index: number): string {
  return `/repo/project-${index}`;
}

/**
 * Write a corpus under `outDir/projects` and a `fixture.json` summary at the
 * root. `outDir` must be empty; the caller owns cleanup.
 */
export function generateFixture(options: FixtureOptions): FixtureSummary {
  const outDir = path.resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  if (readdirSync(outDir).length > 0) {
    throw new Error(`fixture outDir is not empty: ${outDir}`);
  }

  const projectsDir = path.join(outDir, 'projects');
  mkdirSync(projectsDir, { recursive: true });

  const seed = options.seed ?? 1;
  const rand = prng(seed);
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const targetBytes = Math.max(options.targetBytes, 64 << 10);
  const activeBytes = options.activeBytes ?? Math.max(256 << 10, Math.min(Math.floor(targetBytes * 0.1), 512 << 20));
  const projectCount = Math.max(1, options.projectCount ?? 3);
  const forkRate = options.forkRate ?? 0.03;
  const subagentRate = options.subagentRate ?? 0.05;
  // Real transcripts are dominated by tool output: roughly 14 KB per counted
  // event. Small synthetic rows would make a 10GB corpus carry tens of
  // millions of events, which stresses the ledger far beyond the bytes. Large
  // tiers pad the rows to keep the event-per-byte density realistic; smoke
  // keeps the original compact shape.
  const denseRows = targetBytes > 2 * 1024 ** 3;

  let bytes = 0;
  let files = 0;
  let sessions = 0;
  let events = 0;

  const dirs = Array.from({ length: projectCount }, (_, index) => ({
    projectDir: path.join(projectsDir, projectName(index)),
    projectPath: projectPath(index),
  }));

  const activeDir = dirs[0];
  if (!activeDir) throw new Error('fixture has no project directory');
  // The active transcript is the first file: newest mtime, today's rows and a
  // size that makes a full re-parse visible in append measurements.
  const activePlan: SessionPlan = {
    kind: 'main',
    projectDir: activeDir.projectDir,
    projectPath: activeDir.projectPath,
    sessionId: 'active',
    startMs: Math.floor((nowMs - 6 * 3_600_000) / 1000) * 1000,
    events: Math.max(1_000, Math.ceil(activeBytes / 4_000)),
    maxBytes: activeBytes,
    active: true,
    title: true,
    unknown: true,
    synthetic: true,
    costStateEvery: 64,
  };
  const active = writeSession(activePlan, rand, nowMs);
  bytes += active.bytes;
  files += 1;
  sessions += 1;
  events += active.events;

  // A session spread across the last 69 hours keeps at least twelve 5-hour
  // windows inside the read model's 70-hour event query. Without it a corpus
  // with only one active session would show one materialized window while the
  // all-history reference fills twelve empty ones.
  const historyDir = dirs[1] ?? activeDir;
  const history = writeSession(
    {
      kind: 'main',
      projectDir: historyDir.projectDir,
      projectPath: historyDir.projectPath,
      sessionId: 'history',
      startMs: Math.floor((nowMs - 69 * 3_600_000) / 1000) * 1000,
      events: 14,
      stepMs: 5 * 3_600_000,
      fixedStep: true,
      maxBytes: null,
      active: false,
      title: true,
      unknown: false,
      synthetic: false,
      costStateEvery: 0,
    },
    rand,
    nowMs,
  );
  bytes += history.bytes;
  files += 1;
  sessions += 1;
  events += history.events;

  const mains: { sessionId: string; index: number; result: SessionResult }[] = [];
  let forked = false;
  let subagent = false;

  for (let index = 0; (bytes < targetBytes || sessions < 4) && index < 100_000; index += 1) {
    const dir = dirs[index % projectCount];
    if (!dir) throw new Error('fixture project index out of range');
    const startMs =
      index % 4 === 0
        ? Math.floor((nowMs - int(rand, 0, 6) * 3_600_000) / 1000) * 1000
        : Math.floor((nowMs - int(rand, 1, 30) * 86_400_000 - int(rand, 0, 20) * 3_600_000) / 1000) * 1000;
    const sessionId = `s${String(index).padStart(5, '0')}`;
    const plan: SessionPlan = {
      kind: 'main',
      projectDir: dir.projectDir,
      projectPath: dir.projectPath,
      sessionId,
      startMs,
      // Real sessions average a few MB; keeping that ratio makes the session
      // count (and therefore rollup work) scale like the real corpus too.
      events: denseRows ? int(rand, 300, 500) : int(rand, 24, 180),
      maxBytes: null,
      active: false,
      dense: denseRows,
      title: rand() < 0.55,
      unknown: rand() < 0.08,
      synthetic: rand() < 0.08,
      costStateEvery: 32,
    };
    const result = writeSession(plan, rand, nowMs);
    bytes += result.bytes;
    files += 1;
    sessions += 1;
    events += result.events;
    mains.push({ sessionId, index, result });

    if (index > 0 && rand() < forkRate) {
      const forkFile = path.join(dir.projectDir, `${sessionId}-fork.jsonl`);
      copyFileSync(result.file, forkFile);
      const forkAt = new Date(Math.min(nowMs, result.mtimeMs + 1_000));
      utimesSync(forkFile, forkAt, forkAt);
      bytes += statSync(forkFile).size;
      files += 1;
      forked = true;
    }

    if (rand() < subagentRate) {
      const sub = writeSession(
        {
          kind: 'subagent',
          projectDir: dir.projectDir,
          projectPath: dir.projectPath,
          sessionId,
          startMs: startMs + 60_000,
          events: int(rand, 4, 12),
          maxBytes: null,
          active: false,
          dense: denseRows,
          title: false,
          unknown: false,
          synthetic: false,
          costStateEvery: 0,
        },
        rand,
        nowMs,
      );
      bytes += sub.bytes;
      files += 1;
      events += sub.events;
      subagent = true;
    }
  }

  // Keep the layout representative even when a tiny target or an unlucky seed
  // produces no fork/subagent.
  if (!forked && mains.length > 0) {
    const first = mains[0];
    if (!first) throw new Error('fixture has no main session to fork');
    const dir = dirs[first.index % projectCount];
    if (!dir) throw new Error('fixture project index out of range');
    const forkFile = path.join(dir.projectDir, `${first.sessionId}-fork.jsonl`);
    copyFileSync(first.result.file, forkFile);
    const forkAt = new Date(Math.min(nowMs, first.result.mtimeMs + 1_000));
    utimesSync(forkFile, forkAt, forkAt);
    bytes += statSync(forkFile).size;
    files += 1;
  }
  if (!subagent && mains.length > 0) {
    const first = mains[0];
    if (!first) throw new Error('fixture has no main session for a subagent');
    const dir = dirs[first.index % projectCount];
    if (!dir) throw new Error('fixture project index out of range');
    const sub = writeSession(
      {
        kind: 'subagent',
        projectDir: dir.projectDir,
        projectPath: dir.projectPath,
        sessionId: first.sessionId,
        startMs: first.result.mtimeMs + 1_000,
        events: 6,
        maxBytes: null,
        active: false,
        title: false,
        unknown: false,
        synthetic: false,
        costStateEvery: 0,
      },
      rand,
      nowMs,
    );
    bytes += sub.bytes;
    files += 1;
    events += sub.events;
  }

  const summary: FixtureSummary = {
    outDir,
    projectsDir,
    seed,
    targetBytes,
    bytes,
    files,
    sessions,
    events,
    activeFile: active.file,
    generatedAt: now.toISOString(),
  };
  writeFileSync(path.join(outDir, 'fixture.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}
