import type { Item } from '@hermit/protocol';
import { plainText, truncateUnit, type SearchUnit } from './session-search.js';

/**
 * Transcript rows to search units. Kept apart from the matcher so the same
 * conversion runs in a worker (the read model's index job) and on the main
 * thread, with no module state between them.
 */

/** Per-session bounds on retained search text; real sessions are far smaller. */
export const MAX_SESSION_UNIT_CHARS = 1_000_000;
export const MAX_SESSION_UNITS = 10_000;
/** Bounds across every session in the projection (in-memory and persisted). */
export const MAX_PROJECTION_UNIT_CHARS = 32_000_000;
export const MAX_PROJECTION_UNITS = 200_000;

export interface CollectedUnits {
  units: SearchUnit[];
  truncated: boolean;
  dropped: number;
}

function makeUnit(
  id: string,
  itemId: string,
  turnId: string | undefined,
  role: SearchUnit['role'],
  timestamp: string | null,
  raw: string,
): SearchUnit | null {
  const text = truncateUnit(plainText(raw));
  if (!text) return null;
  return {
    id,
    itemId,
    ...(turnId ? { turnId } : {}),
    role,
    timestamp,
    text,
  };
}

interface UnitFields {
  id: string;
  itemId: string;
  turnId: string | undefined;
  role: SearchUnit['role'];
  timestamp: string | null;
  raw: string;
}

function visitItemUnits(item: Item, visit: (fields: UnitFields) => void): void {
  if (item.kind === 'user') {
    visit({
      id: `user:${item.id}`,
      itemId: item.id,
      turnId: item.turnId,
      role: 'user',
      timestamp: item.timestamp,
      raw: item.text,
    });
    return;
  }
  if (item.kind === 'assistant') {
    let blockIndex = 0;
    for (const block of item.blocks) {
      if (block.kind !== 'text') continue;
      visit({
        id: `${item.id}:${blockIndex}`,
        itemId: item.id,
        turnId: item.turnId,
        role: 'assistant',
        timestamp: item.timestamp,
        raw: block.text,
      });
      blockIndex += 1;
    }
    return;
  }
  if (item.kind === 'recap') {
    visit({
      id: `recap:${item.id}`,
      itemId: item.id,
      turnId: item.turnId,
      role: 'recap',
      timestamp: item.timestamp,
      raw: item.text,
    });
    return;
  }
  if (item.kind === 'agent_message') {
    visit({
      id: `agent:${item.id}`,
      itemId: item.id,
      turnId: item.turnId,
      role: 'agent',
      timestamp: item.timestamp,
      raw: item.text,
    });
  }
}

/** User prompts, assistant text blocks, peer messages and recaps become searchable units. */
export function extractUnits(items: Item[]): SearchUnit[] {
  const units: SearchUnit[] = [];
  for (const item of items) {
    visitItemUnits(item, (fields) => {
      const unit = makeUnit(fields.id, fields.itemId, fields.turnId, fields.role, fields.timestamp, fields.raw);
      if (unit) units.push(unit);
    });
  }
  return units;
}

interface BudgetSplit {
  head: SearchUnit[];
  tail: SearchUnit[];
  dropped: number;
}

/**
 * Split an over-budget sequence into a head prefix and a tail suffix. Both are
 * whole-unit slices; the middle is dropped and nothing is backfilled later.
 */
function splitUnitsByBudget(units: SearchUnit[], maxChars: number, maxUnits: number): BudgetSplit {
  if (maxChars <= 0 || maxUnits <= 0) {
    return { head: [], tail: [], dropped: units.length };
  }
  const headChars = Math.floor(maxChars / 2);
  const tailChars = maxChars - headChars;
  const headUnits = Math.floor(maxUnits / 2);
  const tailUnits = maxUnits - headUnits;
  let headEnd = 0;
  let chars = 0;
  while (headEnd < units.length && headEnd < headUnits) {
    const length = units[headEnd]!.text.length;
    if (chars + length > headChars) break;
    chars += length;
    headEnd += 1;
  }
  let tailStart = units.length;
  chars = 0;
  let tailCount = 0;
  while (tailStart > headEnd && tailCount < tailUnits) {
    const length = units[tailStart - 1]!.text.length;
    if (chars + length > tailChars) break;
    chars += length;
    tailStart -= 1;
    tailCount += 1;
  }
  if (tailStart < headEnd) tailStart = headEnd;
  const head = units.slice(0, headEnd);
  const tail = units.slice(tailStart);
  return { head, tail, dropped: units.length - head.length - tail.length };
}

/**
 * Trim a list of units to a shared budget (used across the whole projection).
 * Under budget the list is returned untouched; over budget it keeps the head
 * prefix and rolling tail suffix of that list.
 */
export function trimUnitsToBudget(
  units: SearchUnit[],
  maxChars: number,
  maxUnits: number,
): { units: SearchUnit[]; dropped: number } {
  let totalChars = 0;
  for (const unit of units) totalChars += unit.text.length;
  if (units.length <= maxUnits && totalChars <= maxChars) return { units, dropped: 0 };
  const split = splitUnitsByBudget(units, maxChars, maxUnits);
  return { units: split.head.concat(split.tail), dropped: split.dropped };
}

const TAIL_CHAR_BUDGET = MAX_SESSION_UNIT_CHARS - Math.floor(MAX_SESSION_UNIT_CHARS / 2);
const TAIL_UNIT_BUDGET = MAX_SESSION_UNITS - Math.floor(MAX_SESSION_UNITS / 2);

/**
 * Bounded accumulator for one session's search units. Under both caps its
 * output is identical to `extractUnits` over the same items; over a cap it
 * keeps a fixed head prefix plus a rolling tail suffix, dropping the middle.
 */
export class UnitCollector {
  private all: SearchUnit[] = [];
  private allChars = 0;
  private head: SearchUnit[] | null = null;
  private tail: SearchUnit[] = [];
  private tailHead = 0;
  private tailChars = 0;
  private dropped = 0;
  /** Item creation order for callers whose items receive text after later items. */
  private itemSeq = new Map<string, number>();
  private nextItemSeq = 0;
  private unitOrder = new WeakMap<SearchUnit, number>();

  private get tailCount(): number {
    return this.tail.length - this.tailHead;
  }

  private recordTailDrop(): void {
    const removed = this.tail[this.tailHead]!;
    this.tail[this.tailHead] = undefined as unknown as SearchUnit;
    this.tailHead += 1;
    this.tailChars -= removed.text.length;
    this.dropped += 1;
  }

  private compactTail(): void {
    if (this.tailHead > 1024 && this.tailHead * 2 >= this.tail.length) {
      this.tail = this.tail.slice(this.tailHead);
      this.tailHead = 0;
    }
  }

  private removeRecap(): void {
    if (!this.head) {
      for (let i = this.all.length - 1; i >= 0; i -= 1) {
        const unit = this.all[i]!;
        if (unit.role !== 'recap') continue;
        this.all.splice(i, 1);
        this.allChars -= unit.text.length;
        return;
      }
      return;
    }
    for (let i = this.head.length - 1; i >= 0; i -= 1) {
      if (this.head[i]!.role !== 'recap') continue;
      this.head.splice(i, 1);
      return;
    }
    for (let i = this.tail.length - 1; i >= this.tailHead; i -= 1) {
      if (this.tail[i]!.role !== 'recap') continue;
      const unit = this.tail[i]!;
      this.tailChars -= unit.text.length;
      if (i === this.tailHead) {
        this.tail[this.tailHead] = undefined as unknown as SearchUnit;
        this.tailHead += 1;
      } else {
        this.tail.splice(i, 1);
      }
      return;
    }
  }

  private push(unit: SearchUnit): void {
    if (!this.head) {
      if (this.all.length + 1 <= MAX_SESSION_UNITS && this.allChars + unit.text.length <= MAX_SESSION_UNIT_CHARS) {
        this.all.push(unit);
        this.allChars += unit.text.length;
        return;
      }
      const sequence = this.all;
      sequence.push(unit);
      const split = splitUnitsByBudget(sequence, MAX_SESSION_UNIT_CHARS, MAX_SESSION_UNITS);
      this.head = split.head;
      this.tail = split.tail;
      this.tailHead = 0;
      this.tailChars = 0;
      for (const kept of this.tail) this.tailChars += kept.text.length;
      this.dropped = split.dropped;
      this.all = [];
      this.allChars = 0;
      return;
    }
    this.tail.push(unit);
    this.tailChars += unit.text.length;
    while (this.tailCount > 0 && (this.tailChars > TAIL_CHAR_BUDGET || this.tailCount > TAIL_UNIT_BUDGET)) {
      this.recordTailDrop();
    }
    this.compactTail();
  }

  /** Reserve the item's position before any of its text arrives. */
  noteItem(itemId: string): void {
    if (!this.itemSeq.has(itemId)) this.itemSeq.set(itemId, this.nextItemSeq++);
  }

  add(
    id: string,
    itemId: string,
    turnId: string | undefined,
    role: SearchUnit['role'],
    timestamp: string | null,
    raw: string,
  ): void {
    const unit = makeUnit(id, itemId, turnId, role, timestamp, raw);
    if (!unit) return;
    const order = this.itemSeq.get(itemId);
    if (order !== undefined) this.unitOrder.set(unit, order);
    this.push(unit);
  }

  addAssistantText(
    itemId: string,
    blockIndex: number,
    turnId: string | undefined,
    timestamp: string | null,
    raw: string,
  ): void {
    this.add(`${itemId}:${blockIndex}`, itemId, turnId, 'assistant', timestamp, raw);
  }

  /**
   * A newer recap supersedes any retained one at any position. The old unit is
   * removed even when the new recap normalizes to empty; the new unit sits at
   * the current stream position and dropped units are never backfilled.
   */
  replaceRecap(id: string, itemId: string, turnId: string | undefined, timestamp: string | null, raw: string): void {
    this.removeRecap();
    this.add(`recap:${id}`, itemId, turnId, 'recap', timestamp, raw);
  }

  /** Rewrite turn ids on retained units after a backend aliases its turns. */
  remapTurnIds(aliases: Map<string, string>): void {
    if (aliases.size === 0) return;
    const remap = (unit: SearchUnit): void => {
      if (!unit.turnId) return;
      const alias = aliases.get(unit.turnId);
      if (alias) unit.turnId = alias;
    };
    for (const unit of this.all) remap(unit);
    if (this.head) for (const unit of this.head) remap(unit);
    for (let index = this.tailHead; index < this.tail.length; index += 1) {
      const unit = this.tail[index];
      if (unit) remap(unit);
    }
  }

  private inItemOrder(units: SearchUnit[]): SearchUnit[] {
    if (this.itemSeq.size === 0) return units;
    // Stable by item creation position; blocks of one item keep arrival order.
    const indexed = units.map((unit, index) => ({
      unit,
      order: this.unitOrder.get(unit) ?? Number.MAX_SAFE_INTEGER,
      index,
    }));
    indexed.sort((a, b) => a.order - b.order || a.index - b.index);
    return indexed.map((entry) => entry.unit);
  }

  result(): CollectedUnits {
    if (!this.head) return { units: this.inItemOrder(this.all.slice()), truncated: false, dropped: 0 };
    return {
      units: this.inItemOrder(this.head.concat(this.tail.slice(this.tailHead))),
      truncated: this.dropped > 0,
      dropped: this.dropped,
    };
  }
}

/** Bounded conversion of already-folded items (the Codex index path). */
export function collectUnits(items: Item[]): CollectedUnits {
  const collector = new UnitCollector();
  for (const item of items) {
    if (item.kind === 'user') {
      collector.add(`user:${item.id}`, item.id, item.turnId, 'user', item.timestamp, item.text);
    } else if (item.kind === 'assistant') {
      let blockIndex = 0;
      for (const block of item.blocks) {
        if (block.kind !== 'text') continue;
        collector.addAssistantText(item.id, blockIndex, item.turnId, item.timestamp, block.text);
        blockIndex += 1;
      }
    } else if (item.kind === 'recap') {
      collector.replaceRecap(item.id, item.id, item.turnId, item.timestamp, item.text);
    } else if (item.kind === 'agent_message') {
      collector.add(`agent:${item.id}`, item.id, item.turnId, 'agent', item.timestamp, item.text);
    }
  }
  return collector.result();
}
