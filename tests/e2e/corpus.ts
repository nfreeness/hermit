import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Deterministic transcript corpus for the e2e suite.
 *
 * The specs assert on real UI over real read-model output, so they need
 * transcripts with specific shapes: a compaction boundary, a long turn with
 * enough tool rows to page, a subagent, a met goal. The suite used to read
 * whichever conversations the developer happened to have in
 * `~/.claude/projects`; that made it machine-dependent and silently skipped
 * most assertions on a clean checkout or in CI.
 *
 * This module writes the shapes the specs name. `scripts/e2e-server.mjs`
 * points `CLAUDE_CONFIG_DIR` at the output and seeds the matching project
 * list, so nothing under `~/.claude` is read or written.
 *
 * Fixed ids are part of the contract: specs deep-link to them. They are the
 * ones the suite used before the corpus existed, so the assertions did not
 * have to change.
 */

export const SESSION_IDS = {
  /** Same assistant message written twice; must render once. */
  duplicate: '06be3deb-3cb1-406c-919a-8f8d88ea8597',
  /** Compaction boundary with a summary, plus a goal the CLI already met. */
  compact: '6130ebed-f042-4ed6-83e1-4df20e977ba0',
  compactAlt: '6b379889-c40b-4b53-94a5-3badd35e6afb',
  /** Six prompts: the nav rail has plenty of ticks. */
  nav: '0304a8f1-2a41-4ef4-83d6-4c4a5568b39e',
  /** 600 user prompts: outline auto-fill crosses the 200-entry page limit and samples to 80 DOM ticks. */
  outline: '6d7e8f90-1a2b-4c3d-9e4f-5a6b7c8d9e0f',
  subagent: '74e43701-aad3-4cc4-860b-12f6b20a3354',
  /** Prose, tool calls, prose in one turn. */
  group: 'd0f70fd4-dc6c-4db6-8ae6-20ebed15a710',
  /** One user message taller than the 400px fold, four prompts total. */
  long: '3c4c0413-fd4f-4db6-a7cb-42abd19b21ab',
  /** Three turns: 36 prose blocks, 277 tool cards, 164 thinking blocks. */
  timeline: '5384f0bb-0e39-4848-9841-fa40387cfb61',
  /** Five thinking-heavy turns, longer than the 400-row tail window so an older page exists. */
  pagedTimeline: '8a7b6c5d-4e3f-4021-9b8a-7c6d5e4f3a2b',
  /** Long, paged history whose folded turns still fill the viewport. */
  scroll: '5e6f7081-92a3-4b45-c6d7-e8f901234567',
  /** A finished turn whose process is thinking only. */
  noTool: 'f0eeefe6-9697-42d9-a75c-ba24e9915b88',
  /** First turn ends on a tool call after prose; folding keeps that prose and hides the tool run. */
  toolEnd: 'fa41d7c3-d89b-4b17-914f-18960d9cc586',
  /** Short transcript that never scrolls. */
  short: '6518e441-dab8-4f10-a99e-f6a76370719b',
  /** An active slash goal, for goal editing and blocked-chip layout checks. */
  activeGoal: '7a6b5c4d-3e2f-4019-8a7b-6c5d4e3f2a1b',
  /** Long history named by the "long transcripts" smoke assertion. */
  residue: '0f3b1c2a-9d4e-4f60-8a71-2c5d6e7f8091',
  archived: '1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9',
  pinnedOne: '2b3c4d5e-6f70-4182-93a4-b5c6d7e8f901',
  pinnedTwo: '3c4d5e6f-7081-4293-a4b5-c6d7e8f90123',
  serverSample: '4d5e6f70-8192-4a34-b5c6-d7e8f9012345',
  /** Runs in a symlinked spelling of the checkout, still owned by its project. */
  member: '5e6f7081-9304-4b45-a6d7-e8f901234567',
} as const;

/** Display names seeded into the project list. */
export const PROJECT_NAMES = {
  hermit: 'Hermit',
  packages: 'packages',
  server: 'server',
} as const;

/** The first project is this checkout, so `process.cwd()` matches its path. */
export function projectPaths(repoRoot: string): Record<keyof typeof PROJECT_NAMES, string> {
  return {
    hermit: repoRoot,
    packages: path.join(repoRoot, 'packages'),
    server: path.join(repoRoot, 'server'),
  };
}

/**
 * A second spelling of the checkout, next to the transcript corpus. Sessions
 * written under it canonicalize back to the project root but keep their own
 * `projectPath`, which is what makes them a member of the Hermit project
 * without running in its directory. A real worktree would depend on where the
 * checkout itself lives; this works on a CI checkout too.
 */
export function memberPathFor(claudeConfigDir: string): string {
  return path.join(path.dirname(claudeConfigDir), 'hermit-member');
}

export const TITLES = {
  residue: '项目残留清理',
  duplicate: '重复渲染样本',
  compact: '上下文压缩样本',
  nav: '消息导航样本',
  outline: '大纲长会话样本',
  group: '过程分组样本',
  subagent: '子代理样本',
  long: '长消息样本',
  timeline: '时间线样本',
  pagedTimeline: '分页时间线样本',
  noTool: '无工具思考样本',
  short: '短会话样本',
  activeGoal: '目标进行中样本',
} as const;

/** The marker `fourth-version` greps for after a run transition. */
export const DUPLICATE_MARKER = '我先扫一遍本机的实际配置，再给结论。';

const MODEL = 'claude-sonnet-4-5';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

type Row = Record<string, unknown>;

/** Transcript rows are ordered by this clock; every session gets its own start. */
class Session {
  private uuidCounter = 0;
  private clock: number;
  private parent: string | null = null;
  private readonly owned: Row[] = [];

  constructor(
    readonly id: string,
    readonly cwd: string,
    startMs: number,
  ) {
    this.clock = startMs;
  }

  private uuid(prefix: string): string {
    this.uuidCounter += 1;
    return `${this.id}-${prefix}-${this.uuidCounter}`;
  }

  private stamp(stepMs = 1_000): string {
    this.clock += stepMs;
    return new Date(this.clock).toISOString();
  }

  private push(value: Row): string {
    const uuid = String(value.uuid ?? this.uuid('row'));
    this.owned.push({
      sessionId: this.id,
      cwd: this.cwd,
      isSidechain: false,
      isMeta: false,
      ...value,
      uuid,
    });
    this.parent = uuid;
    return uuid;
  }

  prompt(text: string): string {
    const uuid = this.uuid('prompt');
    this.push({
      type: 'user',
      uuid,
      promptId: uuid,
      ...(this.parent ? { parentUuid: this.parent } : {}),
      timestamp: this.stamp(),
      // Every prompt records the mode in force; without it the summary reports
      // null and the client falls back to the last picked mode (bypass).
      permissionMode: 'default',
      message: { role: 'user', content: text },
    });
    this.parent = uuid;
    return uuid;
  }

  assistant(blocks: Row[], messageId?: string): string {
    const uuid = this.uuid('assistant');
    this.push({
      type: 'assistant',
      uuid,
      ...(this.parent ? { parentUuid: this.parent } : {}),
      timestamp: this.stamp(),
      message: {
        id: messageId ?? this.uuid('msg'),
        model: MODEL,
        usage: {
          input_tokens: 1_200,
          output_tokens: 180,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 80,
          cache_creation: { ephemeral_5m_input_tokens: 80, ephemeral_1h_input_tokens: 0 },
        },
        content: blocks,
      },
    });
    this.parent = uuid;
    return uuid;
  }

  text(value: string): string {
    return this.assistant([{ type: 'text', text: value }]);
  }

  thinking(value: string): string {
    return this.assistant([{ type: 'thinking', thinking: value }]);
  }

  tool(name: string, input: Row, result: string | Record<string, unknown>, toolId?: string): string {
    const id = toolId ?? this.uuid('tool');
    this.assistant([{ type: 'tool_use', id, name, input }]);
    const content =
      typeof result === 'string'
        ? result
        : [{ type: 'text', text: String(result.text ?? '') }, ...((result.images as Row[] | undefined) ?? [])];
    this.push({
      type: 'user',
      uuid: this.uuid('result'),
      parentUuid: this.parent,
      timestamp: this.stamp(),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content }],
      },
    });
    return id;
  }

  /** A result row for a tool call written in a batched assistant row. */
  result(toolId: string, text: string, withImage = false, at?: number): void {
    this.push({
      type: 'user',
      uuid: `${this.id}-result-${toolId}`,
      ...(at !== undefined
        ? { timestamp: new Date(at).toISOString() }
        : { parentUuid: this.parent, timestamp: this.stamp() }),
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: toolId,
            content: withImage
              ? [
                  { type: 'text', text },
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
                ]
              : text,
          },
        ],
      },
    });
  }

  endTurn(messageCount = 4): void {
    this.push({
      type: 'system',
      subtype: 'turn_duration',
      uuid: this.uuid('duration'),
      parentUuid: this.parent,
      timestamp: this.stamp(),
      durationMs: 42_000,
      messageCount,
    });
  }

  /** Automatic compaction: the summary is written before its boundary row. */
  compact(summary: string): void {
    const anchor = this.parent;
    const summaryUuid = this.push({
      type: 'user',
      uuid: this.uuid('compact-summary'),
      ...(anchor ? { parentUuid: anchor } : {}),
      timestamp: this.stamp(),
      isCompactSummary: true,
      message: { role: 'user', content: summary },
    });
    const uuid = this.uuid('compact');
    this.push({
      type: 'system',
      subtype: 'compact_boundary',
      uuid,
      parentUuid: summaryUuid,
      ...(anchor ? { logicalParentUuid: anchor } : {}),
      timestamp: this.stamp(),
      compactMetadata: {
        trigger: 'auto',
        preTokens: 169_000,
        postTokens: 17_500,
        preservedSegment: { headUuid: anchor, anchorUuid: anchor, tailUuid: anchor },
      },
    });
    this.parent = uuid;
  }

  goal(condition: string, met = true): void {
    this.push({
      type: 'attachment',
      uuid: this.uuid('goal'),
      ...(this.parent ? { parentUuid: this.parent } : {}),
      timestamp: this.stamp(),
      attachment: {
        type: 'goal_status',
        condition,
        met,
        iterations: met ? 3 : 1,
        tokens: met ? 1_800 : 600,
        durationMs: met ? 60_000 : 20_000,
      },
    });
  }

  recap(text: string): void {
    this.push({
      type: 'system',
      subtype: 'away_summary',
      uuid: this.uuid('recap'),
      ...(this.parent ? { parentUuid: this.parent } : {}),
      timestamp: this.stamp(),
      content: text,
    });
  }

  take(): Row[] {
    return this.owned;
  }
}

function simple(
  id: string,
  cwd: string,
  startMs: number,
  title: string,
  options: { turns?: number; tools?: number } = {},
): Row[] {
  const session = new Session(id, cwd, startMs);
  const turns = options.turns ?? 1;
  const tools = options.tools ?? 0;
  for (let turn = 0; turn < turns; turn += 1) {
    session.prompt(turn === 0 ? title : `${title}：第 ${turn + 1} 轮`);
    for (let tool = 0; tool < tools; tool += 1) {
      session.tool('Read', { file_path: path.join(cwd, 'README.md') }, 'file contents');
    }
    session.text(`${title}的第 ${turn + 1} 条回答：这段文字用于搜索、摘要和导航。`);
    session.endTurn();
  }
  return session.take();
}

function directoryNameFor(cwd: string): string {
  // Native renames locate the transcript by encoding every non-alphanumeric
  // character one-for-one; collapsing runs would mismatch paths with `/.` etc.
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function writeSessions(claudeDir: string, all: Row[]): void {
  const projectsDir = path.join(claudeDir, 'projects');
  const byProject = new Map<string, Row[]>();
  for (const row of all) {
    const cwd = String(row.cwd);
    const list = byProject.get(cwd) ?? [];
    list.push(row);
    byProject.set(cwd, list);
  }
  for (const [cwd, list] of byProject) {
    const dir = path.join(projectsDir, directoryNameFor(cwd));
    mkdirSync(dir, { recursive: true });
    const bySession = new Map<string, Row[]>();
    for (const row of list) {
      const id = String(row.sessionId);
      const sessionRows = bySession.get(id) ?? [];
      sessionRows.push(row);
      bySession.set(id, sessionRows);
    }
    for (const [id, sessionRows] of bySession) {
      writeFileSync(path.join(dir, `${id}.jsonl`), `${sessionRows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    }
  }
}

export function writeCorpus(options: { claudeConfigDir: string; repoRoot: string }): void {
  const { claudeConfigDir, repoRoot } = options;
  const paths = projectPaths(repoRoot);
  const all: Row[] = [];

  // Duplicate render: the same assistant message id written twice. The parser
  // keeps one item; the DOM must show one answer.
  const duplicate = new Session(SESSION_IDS.duplicate, paths.hermit, Date.UTC(2026, 10, 1, 9, 0));
  duplicate.prompt(TITLES.duplicate);
  duplicate.assistant([{ type: 'text', text: DUPLICATE_MARKER }], 'msg_duplicate');
  duplicate.assistant([{ type: 'text', text: DUPLICATE_MARKER }], 'msg_duplicate');
  duplicate.text('重复行只应渲染一次。');
  duplicate.endTurn();
  all.push(...duplicate.take());

  // Compaction + a goal the CLI already marked met.
  const compact = new Session(SESSION_IDS.compact, paths.hermit, Date.UTC(2026, 10, 2, 9, 0));
  compact.prompt(TITLES.compact);
  compact.text('先看一下上下文。');
  compact.compact('前三轮的目标是排查构建失败；已经定位到 locale catalog 未同步。');
  compact.text('压缩后继续回答第一个问题。');
  compact.endTurn();
  compact.prompt('第二个问题：为什么缺少翻译也能构建？');
  compact.text('缺翻译会回退到源语言，所以构建不报错。');
  compact.endTurn();
  compact.prompt('第三个问题：如何让目标被判定为达成？');
  compact.text('条件满足后会写入一条 goal_status。');
  compact.goal('所有测试通过');
  compact.endTurn();
  compact.prompt('第四个问题：总结一下。');
  compact.text('上下文压缩和目标状态都记录在 transcript 里。');
  compact.endTurn();
  all.push(...compact.take());

  const compactAlt = new Session(SESSION_IDS.compactAlt, paths.hermit, Date.UTC(2026, 10, 3, 9, 0));
  compactAlt.prompt('压缩样本二');
  compactAlt.text('压缩前的回答。');
  compactAlt.compact('这是第二份压缩摘要，用来说明边界可以出现多次。');
  compactAlt.text('压缩后的回答。');
  compactAlt.endTurn();
  compactAlt.prompt('继续。');
  compactAlt.text('第二个回答。');
  compactAlt.endTurn();
  all.push(...compactAlt.take());

  // Six prompts: nav rail ticks and an early question to jump to.
  const nav = new Session(SESSION_IDS.nav, paths.hermit, Date.UTC(2026, 10, 4, 9, 0));
  for (let index = 1; index <= 6; index += 1) {
    nav.prompt(`导航问题 ${index}：这条消息用于消息导航条的预览与跳转。`);
    nav.text(`导航回答 ${index}：对应的正文。`);
    nav.endTurn();
  }
  all.push(...nav.take());

  // 600 short turns with tool rows: exceeds the 200-entry outline page limit
  // (client must auto-fill older pages) and makes the newest tail window too
  // far from the first tick for one bounded target load, exercising budget
  // retry and an around-window replacement.
  const outline = new Session(SESSION_IDS.outline, paths.hermit, Date.UTC(2026, 9, 14, 9, 0));
  for (let index = 0; index < 600; index += 1) {
    outline.prompt(`大纲问题 ${index + 1}：用于全会话导航的稳定条目。`);
    outline.text(`大纲回答 ${index + 1}。`);
    for (let tool = 0; tool < 3; tool += 1) {
      outline.tool('Bash', { command: `echo outline-${index}-${tool}` }, `outline-result-${index}-${tool}`);
    }
    outline.endTurn();
  }
  all.push(...outline.take());

  // Subagent: the parent launches a Task; the child transcript lives under
  // `<sessionId>/subagents`.
  const subagent = new Session(SESSION_IDS.subagent, paths.hermit, Date.UTC(2026, 10, 5, 9, 0));
  subagent.prompt(TITLES.subagent);
  subagent.tool(
    'Task',
    { description: '子代理样本任务', subagent_type: 'general-purpose', prompt: '检查项目结构' },
    '子代理已完成检查。',
    'tool-agent-1',
  );
  subagent.text('子代理返回了结果。');
  subagent.endTurn();
  all.push(...subagent.take());

  // Prose, tools, prose in one turn, repeated so the transcript scrolls and
  // the jump-to-bottom pill has somewhere to appear.
  const group = new Session(SESSION_IDS.group, paths.hermit, Date.UTC(2026, 10, 6, 9, 0));
  for (let turn = 0; turn < 8; turn += 1) {
    group.prompt(turn === 0 ? TITLES.group : `${TITLES.group}：第 ${turn + 1} 轮`);
    group.text('先说明我要做什么：检查配置文件、目录结构和构建脚本，然后给出结论，并标出需要修改的位置。');
    group.tool('Bash', { command: `ls ${turn}` }, `package.json\nREADME.md\nround ${turn}`);
    group.tool('Read', { file_path: path.join(paths.hermit, 'README.md') }, '# Hermit');
    // The first tool-bearing turn ends on work after its opening prose, so
    // folding keeps that prose and hides the process. Later turns add closing
    // prose after the work so folding keeps only the closing answer and hides
    // the earlier prose as well.
    if (turn > 0) {
      group.text('检查完成：配置文件一致，目录结构完整，构建脚本没有遗漏，结论是可以继续。');
    }
    group.endTurn();
  }
  // The recap belongs to the last turn; a folded turn keeps it visible.
  group.recap('本轮工作已合并到主线，阅读位置和折叠状态都保持不变。');
  all.push(...group.take());

  // A user message taller than 400px, then normal turns so the rail has ticks.
  const longText = Array.from(
    { length: 40 },
    (_, index) => `第 ${index + 1} 段：这是一段用于撑高用户气泡的长文本，验证折叠、展开与消息导航。`,
  ).join('\n\n');
  const long = new Session(SESSION_IDS.long, paths.hermit, Date.UTC(2026, 10, 7, 9, 0));
  long.prompt(TITLES.long);
  long.text('收到长消息。');
  long.endTurn();
  long.prompt(longText);
  long.text('长消息的回答。');
  long.endTurn();
  long.prompt('第三个问题。');
  long.text('第三个回答。');
  long.endTurn();
  long.prompt('第四个问题。');
  long.text('第四个回答。');
  long.endTurn();
  all.push(...long.take());

  // Three turns, 36 prose blocks, 277 tool cards, 164 thinking blocks. The
  // numbers are the regression baseline the timeline spec asserts; all of them
  // come from rendered blocks, so the generator writes exactly that many.
  // Each thinking block gets its own assistant row with one tool call: adjacent
  // thinking-only rows are merged into one run by the timeline.
  const timeline = new Session(SESSION_IDS.timeline, paths.hermit, Date.UTC(2026, 10, 8, 9, 0));
  const toolCounts = [92, 92, 93];
  const thinkingCounts = [55, 55, 54];
  let imagesLeft = 25;
  for (let turn = 0; turn < 3; turn += 1) {
    timeline.prompt(`时间线基线第 ${turn + 1} 轮`);
    const tools = toolCounts[turn]!;
    const thinking = thinkingCounts[turn]!;
    const prose = 12;
    // A long tool result is what makes the reading cap and its fade appear in
    // compact mode; the spec asserts that every capped group fades.
    const longResult = `${'检查输出：'.repeat(1)}${Array.from(
      { length: 120 },
      (_, line) => `line ${line + 1}: the transcript keeps this output so the reading cap has something to cut.`,
    ).join('\n')}`;
    for (let tool = 0; tool < tools; tool += 1) {
      const id = `timeline-tool-${turn}-${tool}`;
      const blocks: Row[] = [];
      // Thinking and prose each open their own row, separated by a tool call:
      // adjacent text or thinking blocks merge into one run in the timeline.
      if (tool < thinking) blocks.push({ type: 'thinking', thinking: `思考片段 ${turn}-${tool}` });
      if (tool < prose) {
        blocks.push({ type: 'text', text: `时间线正文 ${turn + 1}-${tool + 1}：这一段的工具调用分布在附近。` });
      }
      blocks.push({ type: 'tool_use', id, name: 'Bash', input: { command: `echo ${turn}-${tool}` } });
      timeline.assistant(blocks);
      const withImage = imagesLeft > 0;
      if (withImage) imagesLeft -= 1;
      timeline.result(id, tool === 0 ? longResult : `结果 ${id}`, withImage);
    }
    timeline.endTurn();
  }
  timeline.recap('这一轮完成了时间线基线的构造。');
  all.push(...timeline.take());

  // Five turns of thinking + tool items: more rows than the 400-row tail
  // window, so the opening window ends inside the history and carries thinking
  // rows of its own. The hover/prepend spec needs a real older page to fetch.
  const pagedTimeline = new Session(SESSION_IDS.pagedTimeline, paths.hermit, Date.UTC(2026, 8, 15, 9, 0));
  for (let turn = 0; turn < 5; turn += 1) {
    pagedTimeline.prompt(turn === 0 ? TITLES.pagedTimeline : `分页时间线第 ${turn + 1} 轮`);
    for (let tool = 0; tool < 92; tool += 1) {
      const id = `paged-timeline-tool-${turn}-${tool}`;
      pagedTimeline.assistant([
        { type: 'thinking', thinking: `分页思考 ${turn}-${tool}` },
        { type: 'text', text: `分页正文 ${turn + 1}-${tool + 1}：用于验证旧页到达时的阅读位置。` },
        { type: 'tool_use', id, name: 'Bash', input: { command: `echo paged-${turn}-${tool}` } },
      ]);
      pagedTimeline.result(id, `分页结果 ${id}`);
    }
    pagedTimeline.endTurn();
  }
  pagedTimeline.recap('分页时间线样本结束。');
  all.push(...pagedTimeline.take());

  // A long, paged transcript whose folded turns still fill the viewport: the
  // reading-position specs open it at the concise level, where only each
  // turn's closing prose is visible. One oversized turn puts a page boundary
  // inside a turn.
  const scroll = new Session(SESSION_IDS.scroll, paths.hermit, Date.UTC(2026, 10, 8, 12, 0));
  // Each folded turn must be taller than a wheel gesture: the reading-position
  // spec scrolls 360px and expects the anchor row to stay the same row.
  const scrollProse = Array.from(
    { length: 24 },
    (_, index) => `阅读位置正文第 ${index + 1} 句：这一行长到足以占满多行，折叠后的 turn 仍然高过一次滚轮的距离。`,
  ).join('');
  for (let turn = 0; turn < 30; turn += 1) {
    // The last turn stays short: the fold spec opens and closes its digest
    // while the transcript is at the bottom, so the digest has to remain in
    // the viewport after opening.
    const prose = turn === 29 ? '最后一轮的结论很短，展开后页头仍在视口内。' : scrollProse;
    scroll.prompt(`阅读位置第 ${turn + 1} 轮：这一段问题用于分页和导航。`);
    scroll.text(`${prose}第 ${turn + 1} 轮的结论在这里。`);
    // Enough rows for two older pages behind the 400-row first page, with two
    // oversized turns so one page boundary lands inside a turn.
    const tools = turn === 12 ? 260 : turn === 20 ? 200 : turn === 29 ? 1 : 10;
    for (let tool = 0; tool < tools; tool += 1) {
      scroll.tool('Bash', { command: `echo scroll-${turn}-${tool}` }, `output ${turn}-${tool}`);
    }
    scroll.text(`${prose}第 ${turn + 1} 轮补充说明。`);
    scroll.endTurn();
  }
  all.push(...scroll.take());

  // A finished turn whose process is thinking only.
  const noTool = new Session(SESSION_IDS.noTool, paths.hermit, Date.UTC(2026, 10, 9, 9, 0));
  noTool.prompt(TITLES.noTool);
  noTool.thinking('先想一下结构，这段过程没有工具调用。');
  noTool.text('结论：纯思考的轮次也要保留结论文本。');
  noTool.endTurn();
  all.push(...noTool.take());

  // First turn ends on a tool run after prose: trailing process rows do not
  // cancel that prose, so folding keeps it and hides the tool run.
  const toolEnd = new Session(SESSION_IDS.toolEnd, paths.hermit, Date.UTC(2026, 10, 9, 12, 0));
  toolEnd.prompt('工具结束轮次样本');
  toolEnd.text('先说明处理步骤，然后调用工具收尾，不再追加结论文本。');
  toolEnd.tool('Bash', { command: 'pnpm check' }, 'checked 12 files');
  toolEnd.endTurn();
  all.push(...toolEnd.take());

  // Two messages only: the transcript never scrolls.
  const short = new Session(SESSION_IDS.short, paths.hermit, Date.UTC(2026, 10, 10, 9, 0));
  short.prompt(TITLES.short);
  short.text('这是一条很短的回答。');
  short.endTurn();
  all.push(...short.take());

  // Active slash goal: the server read model itself reports an active goal,
  // so goal bar editing and blocked layout assertions need no live runtime.
  const activeGoal = new Session(SESSION_IDS.activeGoal, paths.hermit, Date.UTC(2026, 9, 20, 9, 0));
  activeGoal.prompt(TITLES.activeGoal);
  activeGoal.text('先收集当前状态。');
  activeGoal.goal('所有测试通过', false);
  activeGoal.endTurn();
  all.push(...activeGoal.take());

  // Long history used by the "every message renders" smoke test.
  const residue = new Session(SESSION_IDS.residue, paths.hermit, Date.UTC(2026, 10, 11, 9, 0));
  for (let turn = 0; turn < 12; turn += 1) {
    residue.prompt(TITLES.residue);
    residue.tool('Bash', { command: 'git status --short' }, 'nothing to commit');
    residue.text(`清理记录第 ${turn + 1} 条。`);
    residue.endTurn();
  }
  all.push(...residue.take());

  // Archived and pinned rows exercise the sidebar's state filters.
  const archived = new Session(SESSION_IDS.archived, paths.hermit, Date.UTC(2026, 10, 12, 9, 0));
  archived.prompt('归档样本');
  archived.text('这一条会被归档。');
  archived.endTurn();
  all.push(...archived.take());

  all.push(...simple(SESSION_IDS.pinnedOne, paths.packages, Date.UTC(2026, 10, 13, 9, 0), '置顶样本一'));
  all.push(...simple(SESSION_IDS.pinnedTwo, paths.packages, Date.UTC(2026, 10, 14, 9, 0), '置顶样本二'));
  all.push(
    ...simple(SESSION_IDS.serverSample, paths.server, Date.UTC(2026, 10, 15, 9, 0), '服务端会话样本', { tools: 1 }),
  );

  // One conversation runs through a symlinked member spelling of the checkout.
  // It belongs to the Hermit project, but its cwd is not the project root —
  // the new-chat draft must keep the root, not inherit this session's cwd.
  const memberPath = memberPathFor(claudeConfigDir);
  mkdirSync(path.dirname(memberPath), { recursive: true });
  try {
    symlinkSync(repoRoot, memberPath, 'dir');
  } catch {
    // A previous corpus in the same directory already made the alias.
  }
  all.push(...simple(SESSION_IDS.member, memberPath, Date.UTC(2026, 9, 16, 9, 0), '成员拼写样本'));

  writeSessions(claudeConfigDir, all);

  // The child transcript lives next to the parent file, under the session id.
  const agentDir = path.join(
    claudeConfigDir,
    'projects',
    directoryNameFor(paths.hermit),
    SESSION_IDS.subagent,
    'subagents',
  );
  mkdirSync(agentDir, { recursive: true });
  const child = new Session(SESSION_IDS.subagent, paths.hermit, Date.UTC(2026, 10, 5, 9, 5));
  child.prompt('检查项目结构');
  child.text('项目结构已经检查完成。');
  child.endTurn();
  writeFileSync(
    path.join(agentDir, 'agent-1.jsonl'),
    `${child
      .take()
      .map((row) => JSON.stringify(row))
      .join('\n')}\n`,
  );
  writeFileSync(
    path.join(agentDir, 'agent-1.meta.json'),
    `${JSON.stringify({
      agentType: 'general-purpose',
      description: '子代理样本任务',
      toolUseId: 'tool-agent-1',
      finished: true,
    })}\n`,
  );
}
