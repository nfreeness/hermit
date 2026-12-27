import type { AssistantPhase, FoldedReplies, TimelineDetail } from '@hermit/protocol';

/**
 * How much room a display level gives one turn's process by default.
 *
 * The three levels are one axis: how much process height the reader sees
 * before acting. They only pick defaults — every level can be opened and
 * folded by hand, and a row's own content (tool line, thinking Markdown) is
 * the same at every level. The level never withholds information; it decides
 * how much of it is visible without a click.
 *
 * - concise starts a running turn folded to its live status line; an opened
 *   turn shows group titles only, with their bodies closed;
 * - standard starts it open with only the current group's body open and
 *   capped, then folds it to the digest once the turn finishes; an opened
 *   finished turn shows every group body, capped;
 * - detailed starts it open with every group body open and uncapped, and keeps
 *   a finished turn open; the digest becomes its manual fold control.
 *
 * Folding hides process, never prose: the answer is still being written, and a
 * paragraph that folded because a tool call just started would vanish mid-read.
 * `foldedReplies` therefore governs a finished turn only.
 *
 * A manual toggle is not part of this: the caller keeps it for the life of the
 * turn and only asks here when the reader has not placed the turn.
 */
interface TurnPresentation {
  /** The running turn starts open; concise starts it folded to its status line. */
  liveOpen: boolean;
  /** A finished turn starts open; only detailed asks for this. */
  finishedOpen: boolean;
  /** Group bodies start open when their turn is open. */
  groupBodiesOpen: boolean;
  /**
   * While the turn runs, only its current group starts open: the groups it has
   * moved past fold as the next one starts, so the page never grows one open
   * body per step. A group the reader opened by hand stays open; a finished
   * turn opens every body as `groupBodiesOpen` says.
   */
  liveGroupBodiesOnly: boolean;
  /** Open group bodies stop at the reading cap; detailed lets them run on. */
  groupBodiesCapped: boolean;
  /** Settled thinking rows preview their first line beside the title. */
  thinkingPreview: boolean;
  /** Live group titles append the exact target of the current call. */
  liveDetail: boolean;
}

export function turnPresentation(timeline: TimelineDetail): TurnPresentation {
  if (timeline === 'detailed') {
    return {
      liveOpen: true,
      finishedOpen: true,
      groupBodiesOpen: true,
      liveGroupBodiesOnly: false,
      groupBodiesCapped: false,
      thinkingPreview: true,
      liveDetail: true,
    };
  }
  if (timeline === 'standard') {
    return {
      liveOpen: true,
      finishedOpen: false,
      groupBodiesOpen: true,
      liveGroupBodiesOnly: true,
      groupBodiesCapped: true,
      thinkingPreview: true,
      liveDetail: true,
    };
  }
  return {
    liveOpen: false,
    finishedOpen: false,
    groupBodiesOpen: false,
    liveGroupBodiesOnly: false,
    groupBodiesCapped: true,
    thinkingPreview: false,
    liveDetail: false,
  };
}

/**
 * Whether a group's body starts open when the reader has not placed it.
 *
 * Only the live group opens while the turn runs when the level asks for that;
 * a finished turn opens every body as `groupBodiesOpen` says. Manual folding is
 * the component's state, not this rule.
 */
export function defaultGroupBodyOpen(policy: TurnPresentation, active: boolean, live: boolean): boolean {
  return policy.groupBodiesOpen && (!active || !policy.liveGroupBodiesOnly || live);
}

/**
 * Whether a group's body is open, reader placement included.
 *
 * The level's default and `live` come in as `defaultOpen`; a group header the
 * reader toggled wins; and while the standard level's live-only rule applies
 * (`holdRows`), a group the reader has opened a row in counts as placed too —
 * the turn folds the groups it has moved past, but not one the reader is
 * reading a row of. That last rule only ever keeps a group open; it never opens
 * a body the level keeps closed (concise) or changes a finished turn.
 */
export function groupBodyOpen(args: {
  /** `defaultGroupBodyOpen` for this group. */
  defaultOpen: boolean;
  choice: 'open' | 'folded' | null;
  /** The live-only rule applies: the turn runs and the level asks for it. */
  holdRows: boolean;
  /** A row body in this group is open because the reader opened it. */
  heldRow: boolean;
}): boolean {
  if (args.choice === 'folded') return false;
  if (args.choice === 'open') return true;
  return args.defaultOpen || (args.holdRows && args.heldRow);
}

/**
 * Whether a turn starts open when the reader has not placed it.
 *
 * A running turn follows its level's `liveOpen`; a finished turn follows its
 * level's `finishedOpen`. Manual folding is the component's state, not this
 * rule.
 */
export function defaultTurnOpen(active: boolean, liveOpen: boolean, finishedOpen: boolean): boolean {
  return active ? liveOpen : finishedOpen;
}

/** The grouping facts folding needs; a timeline group matches this structurally. */
export interface FoldableGroupFacts {
  readonly kind: 'process' | 'internal' | 'node';
  readonly key: string;
  readonly node?: {
    readonly kind: string;
    readonly key: string;
    readonly phase?: AssistantPhase;
    readonly item?: { readonly kind: string; readonly trigger?: string };
  };
}

/**
 * Whether a group is process/bookkeeping rather than the turn's reply prose.
 *
 * A turn made only of these rows still keeps its header (a static digest)
 * when it has no closing answer to fold around; a plain reply does not.
 */
export function isProcessGroup(group: FoldableGroupFacts): boolean {
  if (group.kind === 'process' || group.kind === 'internal') return true;
  const node = group.node;
  if (node?.kind === 'text') return node.phase === 'commentary';
  if (node?.kind !== 'divider') return false;
  if (node.item?.kind === 'plan') return true;
  return node.item?.kind === 'compact' && node.item.trigger !== 'manual';
}

/**
 * Whether a folded turn hides this group.
 *
 * Process runs and bookkeeping rows are always process. A finished turn also
 * hides intermediate prose when the reader keeps only the final answer. A
 * running turn never folds prose: it is still arriving, and a paragraph that
 * disappeared because a tool call followed it would be lost mid-read.
 *
 * A compaction is process too: the automatic one happens inside the turn, so
 * it folds with the work it interrupted. A manual `/compact` is the reader's
 * own command and stays visible with the bubble it belongs to.
 */
export function foldableGroup(
  group: FoldableGroupFacts,
  foldedReplies: FoldedReplies,
  foldedAnswerKey: string | null,
  live: boolean,
): boolean {
  // A finished turn with no recognizable answer does not fold: hiding only
  // its process would leave a digest with nothing to read.
  if (!live && foldedReplies === 'final' && foldedAnswerKey === null) return false;
  if (group.kind === 'process' || group.kind === 'internal') return true;
  const node = group.node;
  if (node?.kind === 'text') {
    // A runtime-labelled commentary row is progress the runtime itself marks
    // as work, so it folds like the rows around it. Unlabelled prose folds
    // only when it is not the closing answer.
    const intermediate = node.phase === 'commentary' || node.key !== foldedAnswerKey;
    return !live && foldedReplies === 'final' && intermediate;
  }
  if (node?.kind !== 'divider') return false;
  if (node.item?.kind === 'plan') return true;
  return node.item?.kind === 'compact' && node.item.trigger !== 'manual';
}

/**
 * The prose that stays visible in a folded turn when the reader keeps only the
 * final answer: the last non-commentary text row. Process rows and commentary
 * after it are skipped, so a turn that ends on a tool call still keeps the
 * answer the reader was working toward. Returns null only when the turn has no
 * non-commentary text at all.
 */
export function closingAnswerKey(
  nodes: readonly { kind: string; key: string; phase?: AssistantPhase }[],
): string | null {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]!;
    if (node.kind !== 'text') continue;
    // A runtime-labelled commentary row is progress, not the turn's answer;
    // keep looking for the reply it was working toward.
    if (node.phase === 'commentary') continue;
    return node.key;
  }
  return null;
}
