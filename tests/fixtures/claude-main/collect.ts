/**
 * Shared shape of the baseline snapshot.
 *
 * The generator runs against a checked-out `main`; the test runs against this
 * branch. Both call the same functions through these interfaces, so a fixture
 * diff can only come from production code, not from a second copy of the
 * collection logic.
 */

export interface ClaudeParseApi {
  parseSessionFile(file: string, id: string, collectItems?: boolean, includeSidechain?: boolean): unknown;
  parseForIndex(file: string, id: string, collectText: boolean, includeSidechain?: boolean): unknown;
}

export interface ClaudeMapApi {
  parseSessionInit(msg: Record<string, unknown>, runId: string): unknown;
  parseInformational(msg: Record<string, unknown>, runId: string): unknown;
  parseActiveGoal(msg: Record<string, unknown>): unknown;
  isSubagentFrame(msg: Record<string, unknown>): boolean;
}

export interface ClaudeTitleApi {
  parseSkillInvocation(text: string): unknown;
  skillTitleSeed(input: { text: string; skills: ReadonlySet<string>; description?: string }): unknown;
}

export interface TitleCase {
  text: string;
  skills: string[];
  description?: string;
}

/** Stable run id so the expected `session_init` message never depends on a run. */
export const BASELINE_RUN_ID = 'run-baseline';
/** The notice timestamp is wall-clock; the snapshot keeps only its presence. */
export const NOTICE_TIMESTAMP = '<notice-time>';

export function transcriptSnapshot(api: ClaudeParseApi, file: string, id: string): unknown {
  // `forkAnalysis` is worker-only metadata for the fork planner; it is never
  // part of the wire detail and main's baseline predates it.
  const detail = api.parseSessionFile(file, id, true, false) as Record<string, unknown>;
  const { forkAnalysis: _forkAnalysis, ...observableDetail } = detail;
  return {
    detail: observableDetail,
    index: api.parseForIndex(file, id, true, false),
  };
}

export function eventSnapshot(api: ClaudeMapApi, inputs: Record<string, unknown>[]): unknown {
  return inputs.map((msg) => ({
    sessionInit: api.parseSessionInit(msg, BASELINE_RUN_ID),
    informational: api.parseInformational(msg, BASELINE_RUN_ID),
    goal: api.parseActiveGoal(msg),
    subagent: api.isSubagentFrame(msg),
  }));
}

export function titleSnapshot(api: ClaudeTitleApi, cases: TitleCase[]): unknown {
  return cases.map((testCase) => ({
    invocation: api.parseSkillInvocation(testCase.text),
    seed: api.skillTitleSeed({
      text: testCase.text,
      skills: new Set(testCase.skills),
      description: testCase.description,
    }),
  }));
}

/**
 * What a fixture comparison sees: the JSON projection of a value, with the
 * only wall-clock field fixed. `undefined` disappears exactly as it does on
 * the wire, so an optional field added later does not read as a diff.
 */
export function normalizeSnapshot(value: unknown): unknown {
  return walk(JSON.parse(JSON.stringify(value)));
}

function walk(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(walk);
  if (node && typeof node === 'object') {
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) next[key] = walk(value);
    if (next.type === 'notice' && next.item && typeof next.item === 'object') {
      (next.item as Record<string, unknown>).timestamp = NOTICE_TIMESTAMP;
    }
    return next;
  }
  return node;
}
