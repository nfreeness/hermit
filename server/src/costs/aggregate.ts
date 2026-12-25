/**
 * Turns per-file facts into the numbers the cost page shows.
 *
 * Identity rules, in order:
 *   - a project is the `cwd` recorded in the transcript, canonicalized so a
 *     symlink and its target are one project (keying projects by folder
 *     basename merged unrelated repos and split moved ones)
 *   - a session is the transcript id, with its subagent files attached
 *   - a message is `(source, id)`, already namespaced by the adapter; forks
 *     copy rows verbatim, so the same id in two files is one bill.
 *
 * Cost rules:
 *   - a file with `cost-state` records is authoritative. Each process start is
 *     one cumulative bucket; the session total is the sum of buckets, not the
 *     last record. Rows after the last record are still in flight and are
 *     estimated.
 *   - a file without cost-state is estimated from tokens with the pricing
 *     table. An unpriced model contributes tokens but no dollars, and is named
 *     in `unpricedModels`; it is never priced as Sonnet.
 */
import path from 'node:path';
import type {
  CostCoverage,
  CostDayPoint,
  CostHourlyTokens,
  CostModelBreakdown,
  CostPeriod,
  CostPeriodKind,
  CostProjectSummary,
  CostSessionSummary,
  CostSessionSort,
  CostSortOrder,
  CostSourceInfo,
  CostSourceSummary,
  CostSummary,
  CostToolUsage,
  CostWindow,
} from '@hermit/protocol';
import { loadConfig, normalizeHiddenProjects, normalizeProjectVisibility } from '../config.js';
import type { AppConfig } from '../config.js';
import { listProjects } from '../read-model/model.js';
import { createProjectResolver, type ProjectGroupIndex } from '../claude/project-merge.js';
import { resolveVisibleProjects } from '../claude/project-visibility.js';
import { worktrees } from '../claude/worktree-root.js';
import { projectIdFor } from '../claude/project-id.js';
import { canonicalPath } from '../claude/fsutil.js';
import {
  addDays,
  compareDays,
  dayAndHour,
  dayKey,
  dayRange,
  daysBetween,
  isValidDayKey,
  resolveTimeZone,
  serverNow,
  startOfDay,
} from '../time.js';
import { costOf, resolveTariff } from './pricing.js';
import { isAnthropicModel } from './tariffs/makers.js';
import { canonicalModelId } from './tariffs/normalize.js';
import { peakShare } from './tariffs/rules.js';
import type { ConversationFact, SessionCostFact, SourceBatch, UsageEvent, UsageTokens } from './types.js';

/**
 * One conversation after the batches are merged: its deduped events, the
 * surviving cost facts, and the identity the page groups by.
 */
export interface ConversationRecord {
  source: string;
  conversationId: string;
  /** Canonical transcript cwd — the real project, used by session rows. */
  projectKey: string;
  projectPath: string;
  projectName: string;
  /** Canonical target project a manual merge puts this session under. */
  groupKey: string;
  /** Target's display spelling/name, used by the project summary and filter. */
  groupPath: string;
  groupName: string;
  configured: boolean;
  title: string;
  events: UsageEvent[];
  costStates: SessionCostFact[];
  hasCostState: boolean;
  firstAt: string | null;
  lastAt: string | null;
  /** Where a bucket without rows of its own belongs in time. */
  bucketAt: string | null;
  /** The first-seen file's cost-state moment; `bucketAt` falls back from it. */
  bucketCover: string | null;
  /** The first main file's cost-state moment — the only one that covers subagents. */
  coverageUntil: string | null;
  coverageSeen: boolean;
}

export interface CostedEvent {
  event: UsageEvent;
  costUsd: number;
  priced: boolean;
  source: 'cost-state' | 'pricing' | 'unknown';
  /** Canonical model used for the breakdown; null for non-assistant rows. */
  model: string | null;
  /** The id as recorded, with its provider prefix, used to resolve a tariff. */
  rawModel: string | null;
  provider: string | null;
  tokens: UsageTokens;
  /** `occurredAt` parsed once; NaN when absent or invalid. */
  at: number;
  /** Day in the summary's zone, or null when the timestamp is missing. */
  day: string | null;
  /** Hour in the summary's zone, 0 when the timestamp is missing. */
  hour: number;
}

export interface SessionBucket {
  timestamp: string | null;
  model: string;
  provider: string | null;
  costUsd: number;
  tokens: UsageTokens;
  /** False when the model has no known price; the bucket then only has tokens. */
  priced: boolean;
  at: number;
  day: string | null;
  hour: number;
}

/** Parse a timestamp and its server-zone day/hour once, not once per use. */
function timing(
  timestamp: string | null,
  timeZone: string,
): {
  at: number;
  day: string | null;
  hour: number;
} {
  const at = timestampMs(timestamp);
  if (!Number.isFinite(at)) return { at, day: null, hour: 0 };
  return { at, ...dayAndHour(at, timeZone) };
}

const ZERO_USAGE: UsageTokens = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
};

function addUsage(target: UsageTokens, value: UsageTokens): void {
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.cacheWrite1h += value.cacheWrite1h;
}

function usageTotal(value: UsageTokens): number {
  return value.input + value.output + value.cacheRead + value.cacheWrite + value.cacheWrite1h;
}

interface Estimate {
  costUsd: number;
  priced: boolean;
  provider: string | null;
}

/**
 * Price one row at its own instant. The provider comes from the recorded id
 * (a known prefix) or a configured route; a peak rule only applies when the
 * tariff itself is the provider's off-peak price.
 */
function estimate(model: string | null, usage: UsageTokens, at: number): Estimate {
  if (!model) return { costUsd: 0, priced: true, provider: null };
  const resolved = resolveTariff(model, Number.isFinite(at) ? at : undefined);
  if (!resolved) return { costUsd: 0, priced: false, provider: null };
  return {
    costUsd: costOf(resolved, usage),
    priced: true,
    provider: resolved.provider,
  };
}

/**
 * Whether the price table can price this row at this instant. The incremental
 * append path asks the same question as `costSession`; when the answer is no
 * and a cost-state has a blended rate, a fast rollup would disagree with a
 * full rebuild, so the caller falls back instead of duplicating the rule.
 */
export function modelIsPriced(model: string | null, usage: UsageTokens, at: number): boolean {
  return estimate(model, usage, at).priced;
}

/** Relative weight used to spread an authoritative session cost over time. */
function weightOf(model: string | null, usage: UsageTokens, at: number): number {
  const priced = estimate(model, usage, at);
  if (priced.priced && priced.costUsd > 0) return priced.costUsd;
  // An empty row (an aborted call, an error notice) has no share of the bill.
  // A weight of 1 here would outweigh every real row, whose weight is a
  // fraction of a cent, and hand the whole session to the wrong rows.
  return usageTotal(usage);
}

/**
 * Price aggregated tokens that have no per-call rows. The tokens accumulated
 * over a span, so the peak rule is applied by the span's peak share instead of
 * whichever instant the bucket happens to start at.
 */
function estimateSpan(model: string | null, usage: UsageTokens, fromMs: number, toMs: number): Estimate {
  if (!model) return { costUsd: 0, priced: true, provider: null };
  const resolved = resolveTariff(model, Number.isFinite(toMs) ? toMs : undefined);
  if (!resolved) return { costUsd: 0, priced: false, provider: null };
  if (!resolved.peak) {
    return { costUsd: costOf(resolved, usage), priced: true, provider: resolved.provider };
  }
  const offPeak = costOf({ ...resolved, factor: 1 }, usage);
  const share = peakShare(resolved.peak, fromMs, toMs);
  return {
    costUsd: offPeak * (1 + (resolved.peak.factor - 1) * share),
    priced: true,
    provider: resolved.provider,
  };
}

function projectLabel(projectPath: string, configured: Map<string, string>): string {
  const registered = configured.get(projectPath);
  if (registered) return registered;
  return path.basename(projectPath) || projectPath;
}

function canonicalProject(raw: string | null, fallbackDir: string): string {
  if (!raw) return fallbackDir;
  return canonicalPath(raw);
}

function conversationKey(source: string, id: string): string {
  return `${source}\u0000${id}`;
}

/**
 * Merge the per-file batches into conversations.
 *
 * Insertion order is part of the result: a row's owner (and therefore its
 * project and session) is decided by which copy is met first when two copies
 * are equally large, so main files are inserted before a subagent file whose
 * parent transcript is already gone. Batches arrive in file order
 * (mtime ascending), the same order the old single-source scanner used.
 */
function buildConversations(
  batches: SourceBatch[],
  groups: ProjectGroupIndex,
  config: AppConfig,
  configuredRoots: Set<string>,
): ConversationRecord[] {
  const configuredByPath = new Map<string, string>();
  for (const project of config.projects) {
    const canonicalPathValue = canonicalPath(project.path);
    const groupKey = groups.groupOfCanonical(canonicalPathValue);
    const worktree = worktrees.rootOfCanonical(canonicalPathValue) !== canonicalPathValue;
    const source = groups.sourceCanonicals.has(canonicalPathValue) && groupKey !== canonicalPathValue;
    const name = project.name || path.basename(project.path);
    // Detail rows keep the real cwd's own name; only the group root's claim
    // names the group row.
    if (!configuredByPath.has(canonicalPathValue)) configuredByPath.set(canonicalPathValue, name);
    if (!source && !worktree) configuredByPath.set(groupKey, name);
  }
  // Grouping is independent of visibility, but the "未添加项目" label still
  // follows the visible roots: with discovery on, a discovered project is not
  // unadded even though it is not in `config.projects`.
  const byConversation = new Map<string, ConversationRecord>();
  const bucketSet = new Set<string>();

  const ensure = (fact: ConversationFact): ConversationRecord => {
    const key = conversationKey(fact.source, fact.id);
    const existing = byConversation.get(key);
    if (existing) return existing;
    const projectPath = canonicalProject(fact.projectPath, fact.projectDir);
    const groupKey = groups.groupOfCanonical(projectPath);
    const groupPath = groups.spellingOfCanonical(groupKey) ?? groupKey;
    const groupName = configuredByPath.get(groupKey) ?? (path.basename(groupPath) || groupPath);
    const record: ConversationRecord = {
      source: fact.source,
      conversationId: fact.id,
      projectKey: projectPath,
      projectPath,
      projectName: projectLabel(projectPath, configuredByPath),
      groupKey,
      groupPath,
      groupName,
      configured: configuredRoots.has(groupKey),
      title: fact.title,
      events: [],
      costStates: [],
      hasCostState: false,
      firstAt: null,
      lastAt: null,
      bucketAt: null,
      bucketCover: null,
      coverageUntil: null,
      coverageSeen: false,
    };
    byConversation.set(key, record);
    return record;
  };

  for (const batch of batches) {
    for (const fact of batch.conversations) if (!fact.subagent) ensure(fact);
  }
  for (const batch of batches) {
    for (const fact of batch.conversations) if (fact.subagent) ensure(fact);
  }

  for (const batch of batches) {
    for (const fact of batch.conversations) {
      const record = byConversation.get(conversationKey(fact.source, fact.id));
      if (!record) continue;
      // The main transcript names the conversation; a subagent file only fills
      // in when the main file is gone (the record was created by that fact).
      // The project is decided when the record is created — the first main file
      // in batch order — not by whichever main copy comes last: a session moved
      // to another project folder keeps its original project.
      if (!fact.subagent && fact.title) record.title = fact.title;
      if (!fact.subagent && !record.coverageSeen) {
        // The first main file owns the covered range, even when it has no
        // cost-state: a later copy of the same session (another project
        // directory, a resume) must not extend it over the first file's rows.
        record.coverageSeen = true;
        record.coverageUntil = fact.coveredUntil;
      }
      const key = conversationKey(fact.source, fact.id);
      if (!bucketSet.has(key)) {
        // `files[0]`: the first file of this conversation in batch order.
        bucketSet.add(key);
        record.bucketCover = fact.coveredUntil;
      }
      record.hasCostState ||= fact.hasCostState;
      if (fact.firstAt && (!record.firstAt || fact.firstAt < record.firstAt)) {
        record.firstAt = fact.firstAt;
      }
      if (fact.lastAt && (!record.lastAt || fact.lastAt > record.lastAt)) {
        record.lastAt = fact.lastAt;
      }
    }
    for (const fact of batch.sessionCosts) {
      const record = byConversation.get(conversationKey(fact.source, fact.conversationId));
      if (record) record.costStates.push(fact);
    }
    for (const event of batch.events) {
      const record = byConversation.get(conversationKey(event.source, event.conversationId));
      if (record) record.events.push(event);
    }
  }

  const records = [...byConversation.values()];

  // A bucket with no rows of its own is placed at the first file's cost-state
  // moment, falling back to the conversation's own span. The first file can be
  // a subagent transcript, whose `coveredUntil` is what matters; its `lastAt`
  // is earlier than the session's and would move the bucket.
  for (const record of records) {
    record.bucketAt = record.bucketCover ?? record.lastAt ?? record.firstAt;
  }

  // Claude Code's cost-state already covers the session's subagents up to the
  // last record of the *first main file*; a subagent row inside that range is
  // paid by the parent and must not be estimated again. Applied before the
  // facts are deduped: a fork's stale copy may be dropped, but the rows it
  // covered stay covered.
  for (const record of records) {
    if (!record.hasCostState || !record.coverageUntil) continue;
    for (const event of record.events) {
      if (!event.subagent || !event.occurredAt) continue;
      if (event.occurredAt <= record.coverageUntil) event.covered = true;
    }
  }

  // A fork copies cost-state verbatim. A process is identified by `startTime`,
  // and the same process can appear in several files with different totals (the
  // copy is frozen while the original keeps growing). Keep the largest total:
  // keying on the total would count a stale copy as a second process.
  const bestState = new Map<string, { fact: SessionCostFact; record: ConversationRecord }>();
  for (const record of records) {
    for (const fact of record.costStates) {
      const key = conversationKey(fact.source, String(fact.startTime));
      const current = bestState.get(key);
      if (!current || fact.totalUsd > current.fact.totalUsd) {
        bestState.set(key, { fact, record });
      }
    }
  }
  for (const record of records) record.costStates = [];
  for (const { fact, record } of bestState.values()) record.costStates.push(fact);
  for (const record of records) record.costStates.sort((a, b) => a.startTime - b.startTime);

  return records;
}

/**
 * Global event dedup, per source: a fork's copied rows are one API call, one
 * bill.
 *
 * A duplicated id is not always a byte-identical copy: a streaming row can be
 * appended again with a larger usage count. Keep the row with the most tokens
 * so dedup cannot undercount a response; on a tie the first row met keeps the
 * id, and its conversation keeps the call.
 */
function dedupeEvents(records: ConversationRecord[]): void {
  const best = new Map<string, { event: UsageEvent; record: ConversationRecord }>();
  for (const record of records) {
    for (const event of record.events) {
      const key = conversationKey(event.source, event.id);
      const current = best.get(key);
      if (!current || usageTotal(event.tokens) > usageTotal(current.event.tokens)) {
        best.set(key, { event, record });
      }
    }
  }
  for (const record of records) record.events = [];
  for (const { event, record } of best.values()) record.events.push(event);
  for (const record of records) {
    record.events.sort((a, b) => (a.occurredAt ?? '').localeCompare(b.occurredAt ?? ''));
  }
}

export function costSession(
  session: ConversationRecord,
  timeZone: string,
): {
  items: CostedEvent[];
  buckets: SessionBucket[];
} {
  const result: CostedEvent[] = session.events.map((event) => {
    const t = timing(event.occurredAt, timeZone);
    if (!event.assistant || !event.model) {
      return {
        event,
        costUsd: 0,
        priced: true,
        source: 'pricing',
        model: null,
        rawModel: null,
        provider: null,
        tokens: ZERO_USAGE,
        ...t,
      };
    }
    const priced = estimate(event.model, event.tokens, t.at);
    return {
      event,
      costUsd: priced.costUsd,
      priced: priced.priced,
      source: priced.priced ? 'pricing' : 'unknown',
      model: canonicalModelId(event.model),
      rawModel: event.model,
      provider: priced.provider,
      tokens: event.tokens,
      ...t,
    };
  });

  if (!session.hasCostState) return { items: result, buckets: [] };

  // Per-model budgets first, so the model table matches the provider's own
  // split. Anthropic dollars are Claude Code's official figure; a non-Anthropic
  // entry is Claude Code's fallback rate, so those are repriced from the
  // covered rows at their own timestamps (peak hours are per call).
  interface StateModel {
    costUsd: number;
    tokens: UsageTokens;
    priced: boolean;
    entries: number;
    zeroEntries: number;
    startTime: number;
    /** The id as recorded in cost-state; it may carry the provider prefix. */
    raw: string;
  }
  const stateModels = new Map<string, StateModel>();
  let stateEntries = 0;
  for (const state of session.costStates) {
    for (const [model, entry] of Object.entries(state.models)) {
      const key = canonicalModelId(model) ?? model;
      const current = stateModels.get(key) ?? {
        costUsd: 0,
        tokens: { ...ZERO_USAGE },
        priced: true,
        entries: 0,
        zeroEntries: 0,
        startTime: state.startTime,
        raw: model,
      };
      current.entries += 1;
      if (entry.reportedUsd === 0) current.zeroEntries += 1;
      if (isAnthropicModel(key)) current.costUsd += entry.reportedUsd;
      current.startTime = Math.min(current.startTime, state.startTime);
      addUsage(current.tokens, entry.tokens);
      stateModels.set(key, current);
      stateEntries += 1;
    }
  }

  const coveredRows = result.filter((item) => item.event.covered && item.event.assistant && item.model);
  const coveredByModel = new Map<string, CostedEvent[]>();
  for (const item of coveredRows) {
    const key = item.model as string;
    const list = coveredByModel.get(key);
    if (list) list.push(item);
    else coveredByModel.set(key, [item]);
  }

  for (const [key, state] of stateModels) {
    if (isAnthropicModel(key)) continue;
    if (state.entries > 0 && state.zeroEntries === state.entries) {
      // Claude Code reports zero for this model: the provider billed nothing
      // (a free model). The table must not turn that into a paid session.
      state.costUsd = 0;
      state.priced = true;
      continue;
    }
    const rows = coveredByModel.get(key) ?? [];
    // Rows that carry no tokens at all (an aborted call, an error notice) are
    // not coverage: repricing them would replace the provider's whole budget
    // with zero. Fall back to the span in that case, exactly as if the model
    // had no rows.
    const rowTokens = rows.reduce((sum, row) => sum + usageTotal(row.tokens), 0);
    if (rows.length > 0 && rowTokens > 0) {
      let cost = 0;
      let priced = true;
      for (const row of rows) {
        const item = estimate(row.rawModel, row.tokens, row.at);
        cost += item.costUsd;
        priced = priced && item.priced;
      }
      state.costUsd = cost;
      state.priced = priced;
    } else {
      // No covered rows to reprice: the tokens accumulated from the process
      // start to the session's last known moment. Use the recorded id (it
      // keeps a provider prefix) and spread the peak rule over that span.
      const endAt = Date.parse(session.lastAt ?? '') || state.startTime;
      const fromAt = state.startTime > 0 ? state.startTime : endAt;
      const item =
        fromAt < endAt
          ? estimateSpan(state.raw, state.tokens, fromAt, endAt)
          : estimate(state.raw, state.tokens, endAt);
      state.costUsd = item.costUsd;
      state.priced = item.priced;
    }
  }

  const authoritative =
    stateEntries > 0
      ? [...stateModels.values()].reduce((sum, state) => sum + state.costUsd, 0)
      : session.costStates.reduce((sum, state) => sum + state.totalUsd, 0);

  if (authoritative <= 0) {
    // A cost-state of zero means the provider billed nothing (a free model).
    // That applies to the in-flight rows too: their table estimate must not
    // turn a free session into a paid one. A zero caused by an unpriced
    // non-Anthropic model is different: keep the rows so the model is still
    // reported as unpriced.
    const unpricedState = [...stateModels.values()].some((state) => !state.priced);
    if (!unpricedState) {
      for (const item of result) {
        if (item.event.assistant) {
          item.costUsd = 0;
          item.priced = true;
          item.source = 'cost-state';
        }
      }
      return { items: result, buckets: [] };
    }
  }

  const covered = result.filter((item) => item.event.covered && item.event.assistant);
  const weights = covered.map((item) => weightOf(item.rawModel, item.event.tokens, item.at));
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);

  // A covered row is paid by the authoritative total; the table estimate was
  // only a weight. Zero it first so a model Claude Code did not name in
  // cost-state cannot keep its estimate *and* a share of the remainder.
  for (const item of covered) {
    item.costUsd = 0;
    // A covered row whose model has no price must stay unpriced; marking it
    // priced would hide it from the unpriced list and from `hasUnknownCost`.
    item.priced = stateModels.get(item.model ?? '')?.priced ?? true;
    item.source = 'cost-state';
  }

  let allocated = 0;
  const modelWeight = new Map<string, number>();
  covered.forEach((item, index) => {
    const model = item.model ?? '';
    modelWeight.set(model, (modelWeight.get(model) ?? 0) + weights[index]);
  });
  for (const [model, budget] of stateModels) {
    const total = modelWeight.get(model) ?? 0;
    if (total <= 0) continue;
    covered.forEach((item, index) => {
      if (item.model !== model) return;
      const cost = (budget.costUsd * weights[index]) / total;
      item.costUsd += cost;
      allocated += cost;
    });
  }

  // Models present in cost-state but with no transcript rows (background
  // title calls, subagents whose rows were pruned) still have a time: the
  // last covered moment. Their budget is part of `authoritative`, so the
  // remainder must be computed after them. A model whose only rows carry no
  // tokens (aborted calls) is the same case: its budget cannot be split over
  // zero weights, and leaving it to the remainder would hand it to whichever
  // model does have weighted rows.
  const buckets: SessionBucket[] = [];
  const coveredModels = new Set(covered.map((item) => item.model));
  let bucketCost = 0;
  for (const [model, state] of stateModels) {
    if (coveredModels.has(model)) {
      // Already split over this model's rows above; a zero budget has nothing
      // to place, so it must not add an empty bucket either.
      if ((modelWeight.get(model) ?? 0) > 0 || state.costUsd === 0) continue;
    }
    const timestamp = session.bucketAt;
    const t = timing(timestamp, timeZone);
    buckets.push({
      timestamp,
      model,
      provider: resolveTariff(state.raw, Number.isFinite(t.at) ? t.at : undefined)?.provider ?? null,
      costUsd: state.costUsd,
      tokens: state.tokens,
      priced: state.priced,
      ...t,
    });
    bucketCost += state.costUsd;
  }

  const remainder = Math.max(0, authoritative - allocated - bucketCost);
  if (remainder > 0) {
    if (totalWeight > 0) {
      covered.forEach((item, index) => {
        item.costUsd += (remainder * weights[index]) / totalWeight;
      });
    } else if (buckets.length > 0) {
      const share = bucketCost > 0 ? remainder / bucketCost : remainder / buckets.length;
      for (const bucket of buckets) {
        bucket.costUsd += bucketCost > 0 ? bucket.costUsd * share : share;
      }
    } else {
      const timestamp = session.bucketAt;
      buckets.push({
        timestamp,
        model: '',
        provider: null,
        costUsd: remainder,
        tokens: { ...ZERO_USAGE },
        priced: true,
        ...timing(timestamp, timeZone),
      });
    }
  }

  // A row written after the last cost-state (the turn in flight) has no
  // authoritative figure. Price it from the table whenever the model has a
  // known price: the table prices each token kind separately (a DeepSeek cache
  // read is ~50× cheaper than an input token), so a blended $/token taken from
  // a small cost-state sample and applied to a much larger, differently shaped
  // row overstates it by an order of magnitude. The blended rate is only a
  // fallback for a model cost-state billed but the table cannot price.
  const blended = new Map<string, number>();
  for (const [model, state] of stateModels) {
    const tokens = usageTotal(state.tokens);
    if (tokens > 0) blended.set(model, state.costUsd / tokens);
  }
  for (const item of result) {
    if (item.event.covered || !item.event.assistant || !item.model) continue;
    const state = stateModels.get(item.model);
    // A model with no known price stays unpriced; marking it priced would hide
    // it from `unpricedModels` and turn a zero into a silent $0 bill.
    if (state && !state.priced) continue;
    if (state && state.costUsd === 0 && usageTotal(state.tokens) > 0) {
      // The provider billed nothing for this model in this session (a free
      // model); an in-flight row must not turn it into a paid one.
      item.costUsd = 0;
      item.priced = true;
      item.source = 'cost-state';
      continue;
    }
    if (item.priced) {
      // The initial table estimate already priced this row.
      item.source = 'pricing';
      continue;
    }
    const rate = blended.get(item.model);
    if (rate === undefined) continue;
    item.costUsd = usageTotal(item.tokens) * rate;
    item.priced = true;
    item.source = 'cost-state';
  }

  return { items: result, buckets };
}

export function periodBounds(
  kind: CostPeriodKind,
  now: Date,
  timeZone: string,
  customStart?: string,
  customEnd?: string,
): {
  startDay: string;
  endDay: string;
} {
  // The day keys must come from the same boundary the rest of the summary
  // uses. Deriving them from the server zone and then labelling the buckets
  // with `timeZone` shifts `today`/`yesterday`/`week` by a day whenever the
  // two zones disagree on the date (08:00–24:00 Shanghai, the whole evening
  // in the Americas).
  const today = dayKey(now, timeZone);
  if (kind === 'today') return { startDay: today, endDay: today };
  if (kind === 'yesterday') {
    const day = addDays(today, -1);
    return { startDay: day, endDay: day };
  }
  if (kind === 'week') return { startDay: addDays(today, -6), endDay: today };
  if (kind === 'month') return { startDay: addDays(today, -29), endDay: today };
  if (kind === 'custom' && customStart && customEnd && isValidDayKey(customStart) && isValidDayKey(customEnd)) {
    return compareDays(customStart, customEnd) <= 0
      ? { startDay: customStart, endDay: customEnd }
      : { startDay: customEnd, endDay: customStart };
  }
  return { startDay: addDays(today, -29), endDay: today };
}

export function makePeriod(kind: CostPeriodKind, startDay: string, endDay: string, timeZone: string): CostPeriod {
  if (!isValidDayKey(startDay) || !isValidDayKey(endDay)) {
    const today = dayKey(new Date(), timeZone);
    startDay = today;
    endDay = today;
  }
  return {
    kind,
    startDay,
    endDay,
    startAt: startOfDay(startDay, timeZone).toISOString(),
    endAt: startOfDay(addDays(endDay, 1), timeZone).toISOString(),
  };
}

function timestampMs(timestamp: string | null): number {
  if (!timestamp) return Number.NaN;
  return Date.parse(timestamp);
}

/**
 * The model a session row shows: the one with the most tokens. Ties go to the
 * alphabetically first id so the SQLite read path and the in-memory reference
 * implementation (which build the totals in different orders) agree.
 */
export function pickSessionModel(totals: Iterable<[string, number]>): string | null {
  let best: string | null = null;
  let bestValue = -1;
  const ordered = [...totals].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [model, value] of ordered) {
    if (value > bestValue) {
      best = model;
      bestValue = value;
    }
  }
  return best;
}

function sessionModel(items: CostedEvent[], buckets: SessionBucket[]): string | null {
  const totals = new Map<string, number>();
  for (const item of items) {
    if (!item.model) continue;
    totals.set(item.model, (totals.get(item.model) ?? 0) + usageTotal(item.tokens));
  }
  for (const bucket of buckets) {
    totals.set(bucket.model, (totals.get(bucket.model) ?? 0) + usageTotal(bucket.tokens));
  }
  return pickSessionModel(totals);
}

/**
 * One session's contribution to a summary, after the period filter. The
 * reference aggregation and the SQLite read path both produce this shape, so
 * the fold below is the only place that knows how the page's totals are built.
 */
export interface SessionDayAggregate {
  costUsd: number;
  /** Day-point tokens exclude cost-state buckets; the session total includes them. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Non-user items, matching `CostDayPoint.messageCount`. */
  messageCount: number;
  hours: number[];
  /** Tokens by hour, same rule as the day point: item events only. */
  hourTokens: CostHourlyTokens;
}

export interface SessionModelAggregate {
  model: string;
  provider: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /** Assistant items only; buckets do not add a message. */
  messageCount: number;
  priced: boolean;
  source: CostModelBreakdown['source'];
}

export interface SessionAggregate {
  source: string;
  conversationId: string;
  /** The transcript's real cwd. */
  projectPath: string;
  projectName: string;
  /** The manual-merge target the project row and filter use. */
  groupKey: string;
  groupPath: string;
  groupName: string;
  configured: boolean;
  title: string;
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  messageCount: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  firstAt: string | null;
  lastAt: string | null;
  hasUnknown: boolean;
  unpricedModels: string[];
  sessionModel: string | null;
  days: Map<string, SessionDayAggregate>;
  /** Stable insertion order: items first, then cost-state buckets. */
  models: SessionModelAggregate[];
  tools: Map<string, number>;
}

function emptyHourTokens(): CostHourlyTokens {
  return {
    input: Array.from({ length: 24 }, () => 0),
    output: Array.from({ length: 24 }, () => 0),
    cacheRead: Array.from({ length: 24 }, () => 0),
    cacheWrite: Array.from({ length: 24 }, () => 0),
  };
}

/**
 * Fold one conversation's costed rows into the period-filtered aggregate.
 *
 * `withinPeriod` is applied to the final `at`, the same predicate the old
 * one-pass summary used. Day tokens stay items-only while the session tokens
 * include buckets; `corpus.test.ts` freezes that difference.
 */
function aggregateCostedSession(
  session: ConversationRecord,
  costed: { items: CostedEvent[]; buckets: SessionBucket[] },
  withinPeriod: (at: number) => boolean,
): SessionAggregate | null {
  const included = costed.items.filter((item) => withinPeriod(item.at));
  const buckets = costed.buckets.filter((bucket) => withinPeriod(bucket.at));
  if (included.length === 0 && buckets.length === 0) return null;

  const days = new Map<string, SessionDayAggregate>();
  const dayOf = (day: string): SessionDayAggregate => {
    let point = days.get(day);
    if (!point) {
      point = {
        costUsd: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        messageCount: 0,
        hours: Array.from({ length: 24 }, () => 0),
        hourTokens: emptyHourTokens(),
      };
      days.set(day, point);
    }
    return point;
  };

  const models = new Map<string, SessionModelAggregate>();
  const modelOf = (
    model: string,
    provider: string | null,
    source: CostModelBreakdown['source'],
  ): SessionModelAggregate => {
    let row = models.get(model);
    if (!row) {
      row = {
        model,
        provider,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
        messageCount: 0,
        priced: true,
        source,
      };
      models.set(model, row);
    }
    return row;
  };

  const tools = new Map<string, number>();
  const unpriced = new Set<string>();
  let costUsd = 0;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let messageCount = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let hasUnknown = false;

  for (const item of included) {
    const day = item.day;
    if (day) {
      const point = dayOf(day);
      point.costUsd += item.costUsd;
      point.hours[item.hour] += item.costUsd;
      point.hourTokens.input[item.hour] += item.tokens.input;
      point.hourTokens.output[item.hour] += item.tokens.output;
      point.hourTokens.cacheRead[item.hour] += item.tokens.cacheRead;
      point.hourTokens.cacheWrite[item.hour] += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
      if (!item.event.user) point.messageCount += 1;
      point.input += item.tokens.input;
      point.output += item.tokens.output;
      point.cacheRead += item.tokens.cacheRead;
      point.cacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
    }
    costUsd += item.costUsd;
    input += item.tokens.input;
    output += item.tokens.output;
    cacheRead += item.tokens.cacheRead;
    cacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
    if (item.event.user) userMessages += 1;
    else if (item.event.assistant) {
      assistantMessages += 1;
      messageCount += 1;
    }
    toolCalls += item.event.tools.length;
    for (const tool of item.event.tools) tools.set(tool, (tools.get(tool) ?? 0) + 1);
    if (item.event.assistant && !item.priced && item.model) {
      hasUnknown = true;
      unpriced.add(item.model);
    }
    if (item.model && item.event.assistant) {
      const row = modelOf(item.model, item.provider, item.source);
      row.input += item.tokens.input;
      row.output += item.tokens.output;
      row.cacheRead += item.tokens.cacheRead;
      row.cacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
      row.costUsd += item.costUsd;
      row.messageCount += 1;
      if (!item.priced) row.priced = false;
      if (row.source !== item.source) row.source = 'mixed';
    }
    const ts = item.event.occurredAt;
    if (ts && Number.isFinite(item.at)) {
      if (!firstAt || ts < firstAt) firstAt = ts;
      if (!lastAt || ts > lastAt) lastAt = ts;
    }
  }

  for (const bucket of buckets) {
    costUsd += bucket.costUsd;
    input += bucket.tokens.input;
    output += bucket.tokens.output;
    cacheRead += bucket.tokens.cacheRead;
    cacheWrite += bucket.tokens.cacheWrite + bucket.tokens.cacheWrite1h;
    const day = bucket.day;
    if (day) {
      const point = dayOf(day);
      point.costUsd += bucket.costUsd;
      point.hours[bucket.hour] += bucket.costUsd;
    }
    if (!bucket.priced) {
      hasUnknown = true;
      unpriced.add(bucket.model);
    }
    const row = modelOf(bucket.model, bucket.provider, 'cost-state');
    if (!bucket.priced) row.priced = false;
    row.input += bucket.tokens.input;
    row.output += bucket.tokens.output;
    row.cacheRead += bucket.tokens.cacheRead;
    row.cacheWrite += bucket.tokens.cacheWrite + bucket.tokens.cacheWrite1h;
    row.costUsd += bucket.costUsd;
    if (row.source !== 'cost-state') row.source = 'mixed';
  }

  return {
    source: session.source,
    conversationId: session.conversationId,
    projectPath: session.projectPath,
    projectName: session.projectName,
    groupKey: session.groupKey,
    groupPath: session.groupPath,
    groupName: session.groupName,
    configured: session.configured,
    title: session.title,
    costUsd,
    input,
    output,
    cacheRead,
    cacheWrite,
    messageCount,
    userMessages,
    assistantMessages,
    toolCalls,
    firstAt,
    lastAt,
    hasUnknown,
    unpricedModels: [...unpriced],
    sessionModel: sessionModel(included, buckets),
    days,
    models: [...models.values()],
    tools,
  };
}

/**
 * Fold project-filtered session aggregates into the wire summary.
 *
 * The reference path (`buildCostSummary`) and the persistent store's read path
 * both land here; only the period bounds and the source of the aggregates
 * differ. `indexedFiles` replaces the old `scannedFiles` on the store path.
 */
export function summarizeAggregates(
  aggregates: SessionAggregate[],
  options: {
    kind: CostPeriodKind;
    period: CostPeriod;
    timeZone: string;
    now: Date;
    canMergeGroup: (groupKey: string) => boolean;
    windowEvents: { at: number; cost: number }[];
    indexedFiles?: number;
    coverage?: CostCoverage;
    sessionSort?: CostSessionSort;
    sessionOrder?: CostSortOrder;
    /**
     * Runtimes present before the source filter; the page decides whether to
     * offer the filter from this, so a filtered answer must still name every
     * runtime the ledger holds.
     */
    availableSources?: string[];
    /** Per-runtime labels and file coverage; period-independent. */
    sourceInfo?: CostSourceInfo[];
  },
): CostSummary {
  const { period, timeZone, now } = options;
  const dayKeys = dayRange(period.startDay, period.endDay);
  // Hourly tokens are only drawn when the trend has a single day; a long range
  // would carry 24 buckets per day for a view that never reads them.
  const withHourlyTokens = dayKeys.length === 1;
  const days = new Map<string, CostDayPoint>();
  for (const day of dayKeys) {
    days.set(day, {
      day,
      costUsd: 0,
      messageCount: 0,
      sessionCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      hourlyCostUsd: Array.from({ length: 24 }, () => 0),
      ...(withHourlyTokens ? { hourlyTokens: emptyHourTokens() } : {}),
    });
  }

  const projectMap = new Map<string, CostProjectSummary>();
  const modelMap = new Map<string, CostModelBreakdown>();
  const modelSessions = new Map<string, Set<string>>();
  const sourceMap = new Map<string, CostSourceSummary>();
  const sessionList: CostSessionSummary[] = [];
  const toolMap = new Map<string, number>();
  const unpriced = new Set<string>();
  let totalCost = 0;
  let totalMessages = 0;
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;

  for (const aggregate of aggregates) {
    totalCost += aggregate.costUsd;
    totalInput += aggregate.input;
    totalOutput += aggregate.output;
    totalCacheRead += aggregate.cacheRead;
    totalCacheWrite += aggregate.cacheWrite;
    totalMessages += aggregate.messageCount;
    userMessages += aggregate.userMessages;
    assistantMessages += aggregate.assistantMessages;
    toolCalls += aggregate.toolCalls;
    for (const [tool, calls] of aggregate.tools) toolMap.set(tool, (toolMap.get(tool) ?? 0) + calls);
    for (const model of aggregate.unpricedModels) unpriced.add(model);

    for (const [day, point] of aggregate.days) {
      const target = days.get(day);
      if (!target) continue;
      target.costUsd += point.costUsd;
      target.messageCount += point.messageCount;
      target.inputTokens += point.input;
      target.outputTokens += point.output;
      target.cacheReadTokens += point.cacheRead;
      target.cacheWriteTokens += point.cacheWrite;
      for (let hour = 0; hour < 24; hour += 1) {
        target.hourlyCostUsd[hour] += point.hours[hour];
        if (target.hourlyTokens) {
          target.hourlyTokens.input[hour] += point.hourTokens.input[hour];
          target.hourlyTokens.output[hour] += point.hourTokens.output[hour];
          target.hourlyTokens.cacheRead[hour] += point.hourTokens.cacheRead[hour];
          target.hourlyTokens.cacheWrite[hour] += point.hourTokens.cacheWrite[hour];
        }
      }
      target.sessionCount += 1;
    }

    sessionList.push({
      sessionId: aggregate.conversationId,
      source: aggregate.source,
      projectId: projectIdFor(aggregate.projectPath),
      projectPath: aggregate.projectPath,
      projectName: aggregate.projectName,
      title: aggregate.title,
      model: aggregate.sessionModel,
      costUsd: aggregate.costUsd,
      messageCount: aggregate.messageCount,
      userMessages: aggregate.userMessages,
      assistantMessages: aggregate.assistantMessages,
      toolCalls: aggregate.toolCalls,
      firstAt: aggregate.firstAt,
      lastAt: aggregate.lastAt,
      hasUnknownCost: aggregate.hasUnknown,
      unpricedModels: aggregate.unpricedModels,
      inputTokens: aggregate.input,
      outputTokens: aggregate.output,
      cacheReadTokens: aggregate.cacheRead,
      cacheWriteTokens: aggregate.cacheWrite,
    });

    const project = projectMap.get(aggregate.groupKey) ?? {
      projectId: projectIdFor(aggregate.groupPath),
      projectPath: aggregate.groupPath,
      projectName: aggregate.groupName,
      configured: aggregate.configured,
      canMerge: options.canMergeGroup(aggregate.groupKey),
      costUsd: 0,
      percentage: 0,
      sessionCount: 0,
      messageCount: 0,
      lastActiveAt: null,
      unpricedModels: [],
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    project.costUsd += aggregate.costUsd;
    project.sessionCount += 1;
    project.messageCount += aggregate.messageCount;
    project.inputTokens += aggregate.input;
    project.outputTokens += aggregate.output;
    project.cacheReadTokens += aggregate.cacheRead;
    project.cacheWriteTokens += aggregate.cacheWrite;
    for (const model of aggregate.unpricedModels) {
      if (!project.unpricedModels.includes(model)) project.unpricedModels.push(model);
    }
    if (aggregate.lastAt && (!project.lastActiveAt || aggregate.lastAt > project.lastActiveAt)) {
      project.lastActiveAt = aggregate.lastAt;
    }
    projectMap.set(aggregate.groupKey, project);

    const source = sourceMap.get(aggregate.source) ?? {
      source: aggregate.source,
      costUsd: 0,
      sessionCount: 0,
      messageCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    source.costUsd += aggregate.costUsd;
    source.sessionCount += 1;
    source.messageCount += aggregate.messageCount;
    source.inputTokens += aggregate.input;
    source.outputTokens += aggregate.output;
    source.cacheReadTokens += aggregate.cacheRead;
    source.cacheWriteTokens += aggregate.cacheWrite;
    sourceMap.set(aggregate.source, source);

    for (const row of aggregate.models) {
      const model = modelMap.get(row.model) ?? {
        model: row.model,
        provider: row.provider,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        messageCount: 0,
        sessionCount: 0,
        priced: row.priced,
        source: row.source,
      };
      model.inputTokens += row.input;
      model.outputTokens += row.output;
      model.cacheReadTokens += row.cacheRead;
      model.cacheWriteTokens += row.cacheWrite;
      model.costUsd += row.costUsd;
      model.messageCount += row.messageCount;
      if (!row.priced) model.priced = false;
      if (model.source !== row.source) model.source = 'mixed';
      modelMap.set(row.model, model);
      let modelSet = modelSessions.get(row.model);
      if (!modelSet) {
        modelSet = new Set();
        modelSessions.set(row.model, modelSet);
      }
      modelSet.add(conversationKey(aggregate.source, aggregate.conversationId));
    }
  }

  for (const model of modelMap.values()) {
    model.sessionCount = modelSessions.get(model.model)?.size ?? 0;
  }

  const projects = [...projectMap.values()]
    .map((project) => ({
      ...project,
      percentage: totalCost > 0 ? (project.costUsd / totalCost) * 100 : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd);

  // Pagination slices this list, so the order must be total and stable across
  // requests: the tiebreak stays ascending whatever the requested direction.
  // The client never sorts a page itself — a slice's ranking is not the
  // period's ranking.
  const sessionSort = options.sessionSort ?? 'lastAt';
  const descending = (options.sessionOrder ?? 'desc') === 'desc' ? -1 : 1;
  // Two runtimes may reuse a conversation id; the source is part of the row's
  // identity, so it breaks ties before the order can depend on insert order.
  const compareId = (a: CostSessionSummary, b: CostSessionSummary) =>
    a.sessionId.localeCompare(b.sessionId) || a.source.localeCompare(b.source);
  const compareText = (a: CostSessionSummary, b: CostSessionSummary) => {
    const cmp = (a.lastAt ?? '').localeCompare(b.lastAt ?? '');
    return cmp !== 0 ? cmp * descending : compareId(a, b);
  };
  const compareNumber = (
    a: CostSessionSummary,
    b: CostSessionSummary,
    value: (session: CostSessionSummary) => number,
  ) => {
    const left = value(a);
    const right = value(b);
    return left !== right ? (left - right) * descending : compareId(a, b);
  };
  const tokens = (session: CostSessionSummary) =>
    session.inputTokens + session.outputTokens + session.cacheReadTokens + session.cacheWriteTokens;
  if (sessionSort === 'costUsd') {
    sessionList.sort((a, b) => compareNumber(a, b, (session) => session.costUsd));
  } else if (sessionSort === 'messageCount') {
    sessionList.sort((a, b) => compareNumber(a, b, (session) => session.messageCount));
  } else if (sessionSort === 'tokens') {
    sessionList.sort((a, b) => compareNumber(a, b, tokens));
  } else {
    sessionList.sort(compareText);
  }

  const tools: CostToolUsage[] = [...toolMap.entries()]
    .map(([name, calls]) => ({
      name,
      calls,
      percentage: toolCalls > 0 ? (calls / toolCalls) * 100 : 0,
    }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));

  return {
    generatedAt: serverNow(),
    timeZone,
    period,
    serverTime: serverNow(),
    totalCostUsd: totalCost,
    totalSessions: sessionList.length,
    totalMessages,
    userMessages,
    assistantMessages,
    toolCalls,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    cacheWriteTokens: totalCacheWrite,
    averageCostPerSession: sessionList.length > 0 ? totalCost / sessionList.length : 0,
    days: [...days.values()],
    projects,
    models: [...modelMap.values()].sort((a, b) => b.costUsd - a.costUsd),
    sources: [...sourceMap.values()].sort((a, b) => b.costUsd - a.costUsd || a.source.localeCompare(b.source)),
    availableSources: options.availableSources ?? [...sourceMap.keys()].sort(),
    sourceInfo: options.sourceInfo ?? [],
    sessions: sessionList,
    tools,
    windows: buildWindows(options.windowEvents, period, now),
    unpricedModels: [...unpriced],
    hasUnknownCost: unpriced.size > 0,
    indexedFiles: options.indexedFiles ?? 0,
    coverage: options.coverage ?? {
      filesComplete: true,
      pricingStale: false,
      indexing: false,
      pendingFiles: 0,
      pendingSessions: 0,
      oldestPendingMtime: null,
      rollupSeq: 0,
      summaryPending: false,
      summaryError: false,
      ledgerVersion: 0,
    },
  };
}

export interface CostSummaryContext {
  config: AppConfig;
  groups: ProjectGroupIndex;
  canMergeGroup: (groupKey: string) => boolean;
  configuredRoots: Set<string>;
}

/** Visible project roots, without touching the read-model layout caches (worker path). */
function workerConfiguredRoots(
  config: AppConfig,
  groups: ProjectGroupIndex,
  discoveredProjectPaths: readonly string[],
): Set<string> {
  const claimed = new Set<string>();
  for (const project of config.projects) {
    claimed.add(groups.groupOfCanonical(canonicalPath(project.path)));
  }
  const discovered = new Set<string>();
  for (const raw of discoveredProjectPaths) {
    discovered.add(groups.groupOfCanonical(canonicalPath(raw)));
  }
  const hidden = new Set<string>();
  for (const raw of normalizeHiddenProjects(config.hiddenProjects)) {
    const canonical = canonicalPath(raw);
    const root = worktrees.rootOfCanonical(canonical);
    if (root !== canonical || groups.sourceCanonicals.has(root)) continue;
    hidden.add(groups.groupOfCanonical(root));
  }
  const visible = resolveVisibleProjects({
    claimed,
    discovered,
    hidden,
    visibility: normalizeProjectVisibility(config.projectVisibility),
  });
  for (const target of groups.targetCanonicals) {
    if (!hidden.has(target)) visible.add(target);
  }
  for (const source of groups.sourceCanonicals) visible.delete(source);
  return visible;
}

/**
 * The config-derived pieces both summary paths need.
 *
 * The request worker passes its committed config snapshot and the ledger's
 * project paths so it never reads the main thread's layout or config caches;
 * other callers keep the layout-backed visible project set.
 */
export function costSummaryContext(
  config: AppConfig = loadConfig(),
  options: { discoveredProjectPaths?: readonly string[] } = {},
): CostSummaryContext {
  let groups: ProjectGroupIndex;
  let configuredRoots: Set<string>;
  if (options.discoveredProjectPaths !== undefined) {
    // Refresh worktree resolution before building merge groups so a newly
    // created/removed linked worktree is grouped like the main layout would.
    const candidates = new Set<string>();
    for (const project of config.projects) candidates.add(project.path);
    for (const value of normalizeHiddenProjects(config.hiddenProjects)) candidates.add(value);
    for (const merge of config.projectMerges ?? []) {
      candidates.add(merge.from);
      candidates.add(merge.to);
    }
    for (const value of options.discoveredProjectPaths) candidates.add(value);
    for (const raw of candidates) worktrees.rootOfFresh(raw);
    groups = createProjectResolver(config.projectMerges, worktrees);
    configuredRoots = workerConfiguredRoots(config, groups, options.discoveredProjectPaths);
  } else {
    groups = createProjectResolver(config.projectMerges, worktrees);
    configuredRoots = new Set(listProjects(config).map((project) => canonicalPath(project.path)));
  }
  const hiddenGroups = new Set(normalizeHiddenProjects(config.hiddenProjects).map(canonicalPath));
  return {
    config,
    groups,
    canMergeGroup: (groupKey) => !groups.targetCanonicals.has(groupKey) && !hiddenGroups.has(groupKey),
    configuredRoots,
  };
}

export function buildCostSummary(
  batches: SourceBatch[],
  options: {
    kind: CostPeriodKind;
    customStart?: string;
    customEnd?: string;
    timeZone?: string;
    projectPath?: string;
    /** Runtime id; only its sessions are summarized. */
    source?: string;
    scannedFiles?: number;
  },
): CostSummary {
  const timeZone = resolveTimeZone(options.timeZone);
  const now = new Date();
  // One config read for the whole summary: grouping the conversations and
  // filtering by a merged project must use the same merge index, or a merge
  // landing between two reads silently drops a group's spend.
  const context = costSummaryContext();
  const { config, groups, canMergeGroup } = context;
  const allSessions = buildConversations(batches, groups, config, context.configuredRoots);
  dedupeEvents(allSessions);
  const availableSources = [...new Set(allSessions.map((session) => session.source))].sort();
  const projectFilter = options.projectPath ? canonicalPath(options.projectPath) : null;
  const groupFilter = projectFilter === null ? null : groups.groupOfCanonical(projectFilter);
  const sessions = allSessions.filter(
    (session) =>
      (groupFilter === null || session.groupKey === groupFilter) &&
      (options.source === undefined || session.source === options.source),
  );

  const allCosted = new Map<string, { items: CostedEvent[]; buckets: SessionBucket[] }>();
  let earliest: string | null = null;
  let latest: string | null = null;
  for (const session of sessions) {
    const costed = costSession(session, timeZone);
    // Keyed per source as well: a second harness may reuse a conversation id.
    allCosted.set(conversationKey(session.source, session.conversationId), costed);
    for (const item of costed.items) {
      const ts = item.event.occurredAt;
      if (!ts || !Number.isFinite(item.at) || !item.day) continue;
      if (!earliest || ts < earliest) earliest = ts;
      if (!latest || ts > latest) latest = ts;
    }
  }

  // Exact message times anchor the 5-hour windows: a window starts at its
  // first message, not on the clock hour.
  const windowEvents: { at: number; cost: number }[] = [];
  for (const costed of allCosted.values()) {
    for (const item of costed.items) {
      if (Number.isFinite(item.at)) windowEvents.push({ at: item.at, cost: item.costUsd });
    }
  }

  let { startDay, endDay } = periodBounds(options.kind, now, timeZone, options.customStart, options.customEnd);
  if (options.kind === 'all') {
    startDay = earliest ? dayKey(earliest, timeZone) : dayKey(now, timeZone);
    endDay = latest ? dayKey(latest, timeZone) : dayKey(now, timeZone);
  }
  // A 20-year range is enough for any real transcript and keeps a corrupt
  // timestamp from allocating thousands of day buckets.
  if (daysBetween(startDay, endDay) > 7_300) startDay = addDays(endDay, -7_300);
  const period = makePeriod(options.kind, startDay, endDay, timeZone);
  // Parse the bounds once; `inPeriod` used to re-parse both ISO strings for
  // every message and every bucket.
  const periodStartMs = Date.parse(period.startAt);
  const periodEndMs = Date.parse(period.endAt);
  const withinPeriod = (at: number): boolean => Number.isFinite(at) && at >= periodStartMs && at < periodEndMs;

  const aggregates: SessionAggregate[] = [];
  for (const session of sessions) {
    const costed = allCosted.get(conversationKey(session.source, session.conversationId));
    if (!costed) continue;
    const aggregate = aggregateCostedSession(session, costed, withinPeriod);
    if (aggregate) aggregates.push(aggregate);
  }

  return summarizeAggregates(aggregates, {
    kind: options.kind,
    period,
    timeZone,
    now,
    canMergeGroup,
    windowEvents,
    availableSources,
    indexedFiles: options.scannedFiles ?? batches.reduce((sum, batch) => sum + batch.conversations.length, 0),
  });
}

const WINDOW_MS = 5 * 3_600_000;

/**
 * Five-hour usage windows, matching the plan's session limit.
 *
 * Claude Code starts a window at the first request in it, not on a clock hour,
 * so the boundaries come from message timestamps and the reset is exactly five
 * hours after that first message. Only local transcripts are visible, so usage
 * from another device can make a window look like it started later.
 */
function buildWindows(events: { at: number; cost: number }[], period: CostPeriod, now: Date): CostWindow[] {
  const periodStart = Date.parse(period.startAt);
  const periodEnd = Date.parse(period.endAt);
  const nowMs = now.getTime();
  // A window that overlaps the period starts at most five hours before it, so
  // earlier events cannot affect the boundaries shown here.
  const ordered = events
    .filter((event) => event.at > periodStart - WINDOW_MS && event.at < periodEnd)
    .sort((a, b) => a.at - b.at);

  const blocks: { start: number; cost: number }[] = [];
  for (const event of ordered) {
    const last = blocks[blocks.length - 1];
    if (last && event.at < last.start + WINDOW_MS) last.cost += event.cost;
    else blocks.push({ start: event.at, cost: event.cost });
  }

  // Fill the gaps so the timeline is continuous, then run empty windows up to
  // now; an idle "current window" still appears at $0, as on the plan.
  const filled: { start: number; cost: number }[] = [];
  for (const block of blocks) {
    const previousBlock = filled[filled.length - 1];
    if (previousBlock) {
      let cursor = previousBlock.start + WINDOW_MS;
      while (cursor + WINDOW_MS <= block.start) {
        filled.push({ start: cursor, cost: 0 });
        cursor += WINDOW_MS;
      }
    }
    filled.push(block);
  }
  const last = filled[filled.length - 1];
  if (last) {
    let cursor = last.start + WINDOW_MS;
    const fillUntil = Math.min(nowMs, periodEnd);
    while (cursor <= fillUntil) {
      filled.push({ start: cursor, cost: 0 });
      cursor += WINDOW_MS;
    }
  }

  return filled
    .filter((block) => block.start + WINDOW_MS > periodStart && block.start < periodEnd)
    .slice(-12)
    .map((block) => {
      const end = block.start + WINDOW_MS;
      const active = nowMs >= block.start && nowMs < end;
      return {
        start: new Date(block.start).toISOString(),
        end: new Date(end).toISOString(),
        costUsd: block.cost,
        isActive: active,
        remainingMinutes: active ? Math.max(0, Math.round((end - nowMs) / 60_000)) : 0,
      };
    });
}
