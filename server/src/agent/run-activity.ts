import type { Block, SessionActivity, ServerMsg } from '@hermit/protocol';
import { activityForBlock } from '../claude/parser-context.js';

/**
 * The current step of a live run, derived from its event stream with the same
 * rules the web uses for a run in this window: newest running display tool
 * first, otherwise the newest concrete block, and "waiting for the model"
 * whenever the last block is a settled tool or has no text yet. The server
 * keeps only this small projection, never the transcript itself, so a window
 * watching another session can still show a second line.
 *
 * Text streams are capped before truncation: `activityForBlock` only needs the
 * leading excerpt, and a long reply must not keep growing in memory.
 */
const STREAM_TEXT_CAP = 2048;

interface StepBlock {
  blockId: string;
  kind: 'tool' | 'text' | 'thinking';
  hasText: boolean;
  activity?: SessionActivity;
}

interface StreamBlock {
  blockId: string;
  kind: 'text' | 'thinking';
  text: string;
}

export interface RunStepState {
  turnId?: string;
  /** The turn each assistant item was started in, for filtering late frames. */
  itemTurns: Map<string, string>;
  /** Running tool blocks in start order; `null` means the tool has no label. */
  runningTools: Map<string, SessionActivity | null>;
  lastBlock: StepBlock | null;
  stream: StreamBlock | null;
  lastConcrete: { blockId: string; activity: SessionActivity } | null;
}

export function createRunStepState(): RunStepState {
  return { itemTurns: new Map(), runningTools: new Map(), lastBlock: null, stream: null, lastConcrete: null };
}

function resetStep(state: RunStepState, turnId?: string): void {
  state.turnId = turnId;
  state.runningTools.clear();
  state.lastBlock = null;
  state.stream = null;
  state.lastConcrete = null;
}

function blockActivity(kind: 'text' | 'thinking', text: string): SessionActivity | null {
  const block: Block = kind === 'thinking' ? { kind: 'thinking', text } : { kind: 'text', text };
  return activityForBlock(block);
}

function setConcrete(state: RunStepState, blockId: string, activity: SessionActivity): void {
  state.lastConcrete = { blockId, activity };
}

export function applyStepEvent(state: RunStepState, message: ServerMsg, currentTurnId?: string): void {
  const activeTurnId = currentTurnId ?? state.turnId;
  switch (message.type) {
    case 'user_item': {
      const turnId = message.item.turnId;
      // A late item of an old turn must not reset the current step.
      if (turnId && activeTurnId && turnId !== activeTurnId) return;
      // A message sent after a pause opens a new turn; a steer into a working
      // turn keeps the blocks already on screen.
      if (turnId && state.turnId !== turnId) resetStep(state, turnId);
      return;
    }
    case 'assistant_started': {
      if (message.turnId) state.itemTurns.set(message.itemId, message.turnId);
      const turnId = message.turnId ?? activeTurnId;
      // An old turn's frame keeps its blocks out of the current step.
      if (turnId && activeTurnId && turnId !== activeTurnId) return;
      if (turnId && state.turnId !== turnId) resetStep(state, turnId);
      return;
    }
    case 'block_started': {
      const owner = state.itemTurns.get(message.itemId);
      if (owner !== undefined && activeTurnId !== undefined && owner !== activeTurnId) return;
      const block = message.block;
      if (block.kind === 'tool') {
        const activity = activityForBlock(block);
        state.runningTools.set(message.blockId, activity);
        state.lastBlock = {
          blockId: message.blockId,
          kind: 'tool',
          hasText: false,
          ...(activity ? { activity } : {}),
        };
        state.stream = null;
        if (activity) setConcrete(state, message.blockId, activity);
        return;
      }
      const text = block.text;
      const hasText = text.trim().length > 0;
      const activity = hasText ? blockActivity(block.kind, text) : null;
      state.lastBlock = {
        blockId: message.blockId,
        kind: block.kind,
        hasText,
        ...(activity ? { activity } : {}),
      };
      state.stream = { blockId: message.blockId, kind: block.kind, text: text.slice(0, STREAM_TEXT_CAP) };
      if (activity) setConcrete(state, message.blockId, activity);
      return;
    }
    case 'block_delta': {
      const owner = state.itemTurns.get(message.itemId);
      if (owner !== undefined && activeTurnId !== undefined && owner !== activeTurnId) return;
      if (state.stream?.blockId !== message.blockId) {
        const last = state.lastBlock;
        if (!last || last.blockId !== message.blockId || last.kind === 'tool') return;
        // A delta for a block whose start we skipped still has a readable
        // prefix if it is the newest block.
        state.stream = { blockId: message.blockId, kind: message.channel, text: '' };
      }
      const stream = state.stream;
      if (stream.text.length < STREAM_TEXT_CAP) {
        stream.text = (stream.text + message.text).slice(0, STREAM_TEXT_CAP);
      }
      const hasText = stream.text.trim().length > 0;
      const activity = hasText ? blockActivity(stream.kind, stream.text) : null;
      if (state.lastBlock?.blockId === message.blockId) {
        state.lastBlock = {
          ...state.lastBlock,
          hasText,
          ...(activity ? { activity } : {}),
        };
      }
      if (activity) setConcrete(state, message.blockId, activity);
      return;
    }
    case 'tool_input': {
      const owner = state.itemTurns.get(message.itemId);
      if (owner !== undefined && activeTurnId !== undefined && owner !== activeTurnId) return;
      const current = state.runningTools.get(message.blockId);
      if (!current || current.kind !== 'tool') return;
      const next = activityForBlock({
        kind: 'tool',
        id: message.blockId,
        name: current.name,
        input: message.input,
      });
      if (!next) return;
      state.runningTools.set(message.blockId, next);
      if (state.lastBlock?.blockId === message.blockId) {
        state.lastBlock = { ...state.lastBlock, activity: next };
      }
      if (state.lastConcrete?.blockId === message.blockId) setConcrete(state, message.blockId, next);
      return;
    }
    case 'tool_result': {
      const owner = state.itemTurns.get(message.itemId);
      if (owner !== undefined && activeTurnId !== undefined && owner !== activeTurnId) return;
      state.runningTools.delete(message.blockId);
      return;
    }
    case 'turn_end': {
      resetStep(state);
      return;
    }
    default:
      return;
  }
}

/** The concrete step to show right now; `null` means waiting on the model. */
export function currentStepActivity(state: RunStepState): SessionActivity | null {
  let running: SessionActivity | null = null;
  for (const activity of state.runningTools.values()) {
    // Parallel calls finish in any order: the newest displayable one wins.
    if (activity) running = activity;
  }
  if (running) return running;
  if (state.runningTools.size === 0) {
    const last = state.lastBlock;
    if (!last || last.kind === 'tool' || !last.hasText) return null;
    return last.activity ?? null;
  }
  // Only running tools without a label (questions, todo writes) are active:
  // the web falls back to the newest concrete step already on screen.
  return state.lastConcrete?.activity ?? null;
}

export function sameSessionActivity(
  a: SessionActivity | null | undefined,
  b: SessionActivity | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'waiting' && b.kind === 'waiting') return a.reason === b.reason && a.stage === b.stage;
  if (a.kind === 'tool' && b.kind === 'tool') {
    if (a.name !== b.name) return false;
    const aKeys = Object.keys(a.input);
    const bKeys = Object.keys(b.input);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => a.input[key] === b.input[key]);
  }
  if (a.kind === 'thinking' && b.kind === 'thinking') return a.text === b.text;
  if (a.kind === 'reply' && b.kind === 'reply') return a.text === b.text;
  return false;
}
