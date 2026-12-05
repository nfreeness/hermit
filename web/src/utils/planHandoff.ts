import type { AgentBackend, AgentBackendInfo, Item } from '@hermit/protocol';
import { supportsFeature } from './backend';

/**
 * The text one approved plan sends to the next turn.
 *
 * Only a plan snapshot counts: it is the runtime's own structured plan, and
 * joining its steps is what the approval endpoint expects. Assistant prose is
 * never a stand-in — a turn that merely talked about work looks exactly like
 * one that planned it, so a prose fallback would offer the previous turn's
 * answer as a plan the next time the reader enters plan mode.
 *
 * Only the latest turn is read. An approved plan stays in the transcript after
 * its turn ends, so scanning the whole history would offer the previous plan
 * again.
 */
export interface PlanHandoffText {
  /** Markdown handed to `POST /api/sessions/:id/plan-approval`. */
  markdown: string;
  /** The item the text came from; dismissal is scoped to it. */
  sourceId: string;
  /** Steps in the plan snapshot. */
  steps: number;
  /** The turn the text belongs to; null when no item carries a turn id. */
  turnId: string | null;
}

export function planHandoffText(items: readonly Item[]): PlanHandoffText | null {
  // The last turn id seen from the end; items without one (a transcript that
  // predates turn ids) leave the whole history as the single turn.
  let latestTurnId: string | null = null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const turnId = items[index].turnId;
    if (turnId) {
      latestTurnId = turnId;
      break;
    }
  }
  const inLatestTurn = (item: Item): boolean => latestTurnId === null || item.turnId === latestTurnId;

  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== 'plan' || !inLatestTurn(item)) continue;
    const steps = item.plan.items.map((entry) => entry.content.trim()).filter(Boolean);
    if (steps.length === 0) continue;
    // The runtime's own markdown goes out unchanged; only a plan that arrived
    // as structured steps needs the client to number them.
    const markdown = item.plan.markdown?.trim();
    return {
      markdown: markdown || steps.map((content, step) => `${step + 1}. ${content}`).join('\n'),
      sourceId: item.id,
      steps: steps.length,
      turnId: latestTurnId,
    };
  }
  return null;
}

/** Identity of one offered plan, for dismissal and approved-plan exclusion. */
export function planHandoffKey(sessionId: string, text: PlanHandoffText): string {
  return `${sessionId}:${text.turnId ?? 'no-turn'}:${text.sourceId}`;
}

/** Everything the card needs to know before it is allowed on screen. */
interface PlanHandoffGate {
  backends: readonly AgentBackendInfo[] | null | undefined;
  backend: AgentBackend | null | undefined;
  chatMode: 'normal' | 'plan';
  sessionId: string | null;
  /** A live run, an external writer, or an unanswered card. */
  busy: boolean;
  text: PlanHandoffText | null;
}

/**
 * Whether the runtime hands plan approval to the client *and* the conversation
 * is in a state where approving means something.
 *
 * The capability list has to be answered: `supportsFeature` treats an unknown
 * list as the Claude Code baseline, but this baseline is "every feature",
 * while Claude's plan approval is its own ExitPlanMode card. Answering "unknown
 * shows the card" would put this entry on a Claude conversation, so unknown
 * keeps it hidden here.
 */
export function offersPlanHandoff(gate: PlanHandoffGate): boolean {
  return (
    Boolean(gate.backends) &&
    Boolean(gate.sessionId) &&
    gate.chatMode === 'plan' &&
    !gate.busy &&
    gate.text !== null &&
    supportsFeature(gate.backends, gate.backend, 'planHandoff')
  );
}

/** Why an approval stopped before the prompt was sent. */
type PlanHandoffFailureReason = 'empty_prompt' | 'disconnected' | 'exit_timeout';

export class PlanHandoffFailure extends Error {
  readonly reason: PlanHandoffFailureReason;

  constructor(reason: PlanHandoffFailureReason) {
    super(reason);
    this.name = 'PlanHandoffFailure';
    this.reason = reason;
  }
}

/**
 * The approval sequence: ask the server for the turn's prompt, leave plan mode
 * through the existing `exit_plan` path, then send it as an ordinary run.
 *
 * `exitPlan` resolves only after the server has applied the new mode; sending
 * earlier would make the run request carry `plan` again and the turn would
 * never leave planning. Nothing is sent when a step fails.
 */
export async function runPlanHandoff(steps: {
  prepare: () => Promise<{ prompt: string }>;
  exitPlan: () => void | Promise<void>;
  send: (prompt: string) => boolean;
}): Promise<string> {
  const result = await steps.prepare();
  const prompt = typeof result?.prompt === 'string' ? result.prompt.trim() : '';
  if (!prompt) throw new PlanHandoffFailure('empty_prompt');
  await steps.exitPlan();
  if (!steps.send(prompt)) throw new PlanHandoffFailure('disconnected');
  return prompt;
}
