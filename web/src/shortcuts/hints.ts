import type { NumberShortcutTarget } from '@hermit/protocol';
import {
  SESSION_SLOT_IDS,
  formatCombo,
  secondaryNumberCombo,
  type ShortcutCombo,
  type ShortcutId,
  type ShortcutPlatform,
} from './registry';

export type ShortcutModifierKey = 'meta' | 'ctrl' | 'alt';

export interface SessionNumberHints {
  /** The modifier held to reveal the row numbers; null when none can fire. */
  modifier: ShortcutModifierKey | null;
  /** Labels for slots 1–9; an empty string means that slot is unbound. */
  labels: string[];
}

function modifierOf(combo: ShortcutCombo | null | undefined): ShortcutModifierKey | null {
  if (!combo) return null;
  if (combo.meta) return 'meta';
  if (combo.ctrl) return 'ctrl';
  if (combo.alt) return 'alt';
  return null;
}

const MODIFIERS: ShortcutModifierKey[] = ['meta', 'ctrl', 'alt'];

/**
 * One modifier key is held at a time, but every slot is rebindable. Use the
 * modifier that still covers the most bound slots, so rebinding slot 1 away
 * does not blank the whole row; slots under a different modifier stay hidden.
 */
function revealModifier(combos: ReadonlyArray<ShortcutCombo | null>): ShortcutModifierKey | null {
  let best: ShortcutModifierKey | null = null;
  let bestCount = 0;
  for (const modifier of MODIFIERS) {
    const count = combos.filter((combo) => modifierOf(combo) === modifier).length;
    if (count > bestCount) {
      best = modifier;
      bestCount = count;
    }
  }
  return best;
}

/**
 * The number row that currently targets conversations, as the hints the
 * sidebar shows while its modifier is held. The primary row follows the
 * user's chats/tabs choice; the secondary row does the other job.
 */
export function sessionNumberHints(
  primaryTarget: NumberShortcutTarget,
  platform: ShortcutPlatform,
  effective: ReadonlyMap<ShortcutId, ShortcutCombo | null>,
): SessionNumberHints {
  if (primaryTarget === 'chats') {
    const combos = SESSION_SLOT_IDS.map((id) => effective.get(id) ?? null);
    const modifier = revealModifier(combos);
    return {
      modifier,
      labels: combos.map((combo) => (combo && modifierOf(combo) === modifier ? formatCombo(combo, platform) : '')),
    };
  }
  const combos = SESSION_SLOT_IDS.map((_, index) => secondaryNumberCombo(index + 1, platform));
  return {
    modifier: revealModifier(combos),
    labels: combos.map((combo) => formatCombo(combo, platform)),
  };
}
