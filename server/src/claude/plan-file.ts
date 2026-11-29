import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CLAUDE_CONFIG_DIR } from '../config.js';
import { sessionFilePath } from './store.js';

const PLANS_DIR = path.resolve(CLAUDE_CONFIG_DIR, 'plans');
const MAX_PLAN_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const PLAN_ATTACHMENTS = new Set(['plan_mode', 'plan_mode_exit']);
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Enough for a long fork chain; older plans are not what the user is approving. */
const MAX_CANDIDATES = 32;

interface RecoveredPlan {
  plan: string;
  planFilePath: string;
}

export interface PlanPayload {
  plan: string;
  planFilePath?: string;
}

/** Only read plan files the CLI itself owns, never arbitrary attachment paths. */
function isPlanFile(file: string): boolean {
  const resolved = path.resolve(file);
  return path.dirname(resolved) === PLANS_DIR && resolved.endsWith('.md');
}

function readPlanText(file: string): string | null {
  if (!isPlanFile(file)) return null;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PLAN_BYTES) return null;
    const text = readFileSync(file, 'utf8');
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

function readTranscript(file: string): string | null {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TRANSCRIPT_BYTES) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Claude Code keeps the active plan at `<config>/plans/<transcript slug>.md`
 * and inlines it into `ExitPlanMode` itself (`normalizeToolInput`). A session
 * forked through the SDK gets a fresh transcript slug while the plan file stays
 * under the parent's slug, so the CLI cannot find it, injects nothing, and the
 * approval arrives with an empty `plan`.
 *
 * Recover the text read-only from what the transcript itself points at, newest
 * first: every plan attachment's `planFilePath` and each row's own
 * `<plans>/<slug>.md`. A fork keeps the parent's plan attachments, so the
 * newest one can name the fork's missing file while an older one still points
 * at the parent's existing plan; the first readable candidate wins.
 */
export function recoverPlanForSession(sessionId: string): RecoveredPlan | null {
  const file = sessionFilePath(sessionId);
  if (!file) return null;
  const raw = readTranscript(file);
  if (!raw) return null;

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    if (seen.has(candidate) || candidates.length >= MAX_CANDIDATES) return;
    seen.add(candidate);
    candidates.push(candidate);
  };

  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line) continue;
    const maybeAttachment = line.includes('plan_mode');
    const maybeSlug = line.includes('"slug"');
    if (!maybeAttachment && !maybeSlug) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof row.slug === 'string' && SLUG_RE.test(row.slug)) {
      add(path.join(PLANS_DIR, `${row.slug}.md`));
    }
    const attachment = row.attachment as Record<string, unknown> | undefined;
    if (
      attachment &&
      PLAN_ATTACHMENTS.has(String(attachment.type)) &&
      typeof attachment.planFilePath === 'string' &&
      attachment.planFilePath
    ) {
      add(attachment.planFilePath);
    }
  }

  for (const candidate of candidates) {
    const plan = readPlanText(candidate);
    if (plan) return { plan, planFilePath: path.resolve(candidate) };
  }
  return null;
}

/**
 * Approval payload for a plan dialog. The CLI normally sends the inlined plan;
 * when it sent none (fork slug drift) recover the text from the transcript, and
 * keep an explicit `planFilePath` if the CLI provided one.
 */
export function resolvePlanPayload(
  sessionId: string | null | undefined,
  plan: string,
  planFilePath: string | undefined,
): PlanPayload {
  const asSent: PlanPayload = planFilePath ? { plan, planFilePath } : { plan };
  if (plan || !sessionId) return asSent;
  const recovered = recoverPlanForSession(sessionId);
  if (!recovered) return asSent;
  return { plan: recovered.plan, planFilePath: planFilePath ?? recovered.planFilePath };
}

/**
 * Input to return with an `ExitPlanMode` approval. `ExitPlanMode` does not take
 * the plan as a parameter normally, but the CLI accepts it back and writes it to
 * its own plan path — the path it names when an approval arrives without one.
 */
export function exitPlanInput(input: Record<string, unknown>, payload: PlanPayload): Record<string, unknown> {
  return {
    ...input,
    plan: payload.plan,
    ...(payload.planFilePath ? { planFilePath: payload.planFilePath } : {}),
  };
}
