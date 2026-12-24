import type { ImageRef } from '@hermit/protocol';

/** The composer's image cap. One source for the UI and the state writes. */
export const MAX_IMAGES = 6;

/**
 * The composer's attachment state. `ImageRef.id` is a content hash, so two
 * uploads of the same file share it; `imageKeys` holds one unique instance key
 * per image in the same position and travels with drafts.
 */
export interface AttachmentState {
  images: ImageRef[];
  imageKeys: string[];
}

/** One freshly uploaded image paired with the key minted when it arrived. */
export interface IncomingAttachment {
  image: ImageRef;
  key: string;
}

let fallbackSeq = 0;

/** A unique key for one composer attachment instance (never derived from content). */
export function createAttachmentKey(uuidSource?: () => string | undefined): string {
  const uuid = (uuidSource ?? (() => globalThis.crypto?.randomUUID?.()))();
  if (uuid) return uuid;
  fallbackSeq += 1;
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${fallbackSeq.toString(36)}`;
}

/**
 * Pair images with their instance keys by position. Missing or non-string
 * keys are generated at that position; duplicate keys keep the first and mint
 * fresh keys for the repeats, so the result is always equal length and unique.
 */
export function reconcileAttachments(images: readonly ImageRef[], rawKeys?: readonly unknown[]): AttachmentState {
  const keys = Array.isArray(rawKeys) ? rawKeys : [];
  const seen = new Set<string>();
  const imageKeys = images.map((_, index) => {
    const candidate = keys[index];
    if (typeof candidate === 'string' && candidate.length > 0 && !seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
    let next = createAttachmentKey();
    while (seen.has(next)) next = createAttachmentKey();
    seen.add(next);
    return next;
  });
  return { images: [...images], imageKeys };
}

/**
 * Append newly uploaded images to the latest state and truncate to the cap.
 * `addedKeys` names the images that actually fit, so only those play the
 * enter animation and the caller can warn when a batch was clipped.
 */
export function appendAttachments(
  state: AttachmentState,
  incoming: readonly IncomingAttachment[],
  max: number = MAX_IMAGES,
): { state: AttachmentState; addedKeys: string[] } {
  const room = Math.max(0, max - state.images.length);
  if (room === 0 || incoming.length === 0) {
    return { state, addedKeys: [] };
  }
  const accepted = incoming.slice(0, room);
  const merged = reconcileAttachments(
    [...state.images, ...accepted.map((entry) => entry.image)],
    [...state.imageKeys, ...accepted.map((entry) => entry.key)],
  );
  const kept = merged.images.length;
  const stateKeys = Math.min(state.images.length, kept);
  return {
    state: {
      images: merged.images.slice(0, kept),
      imageKeys: merged.imageKeys.slice(0, kept),
    },
    addedKeys: merged.imageKeys.slice(stateKeys),
  };
}

/** Remove one image by its instance key; the other images keep their keys. */
export function removeAttachment(state: AttachmentState, key: string): AttachmentState {
  const index = state.imageKeys.indexOf(key);
  if (index < 0) return state;
  return {
    images: state.images.filter((_, position) => position !== index),
    imageKeys: state.imageKeys.filter((_, position) => position !== index),
  };
}

/**
 * Track which chips owe the enter animation. Only keys that just arrived from
 * an upload are added; restored drafts and session switches never pass here.
 * Reduced motion keeps the set as-is.
 */
export function addEnteringKeys(
  current: ReadonlySet<string>,
  addedKeys: readonly string[],
  reducedMotion: boolean,
): Set<string> {
  const base = current instanceof Set ? current : new Set(current);
  if (reducedMotion || addedKeys.length === 0) return base;
  if (addedKeys.every((key) => base.has(key))) return base;
  const next = new Set(base);
  for (const key of addedKeys) next.add(key);
  return next;
}

/** Drop enter-animation keys whose chip is no longer in the list. */
export function retainEnteringKeys(current: ReadonlySet<string>, imageKeys: readonly string[]): Set<string> {
  const base = current instanceof Set ? current : new Set(current);
  if (base.size === 0) return base;
  const present = new Set(imageKeys);
  let changed = false;
  const next = new Set<string>();
  for (const key of base) {
    if (present.has(key)) next.add(key);
    else changed = true;
  }
  return changed ? next : base;
}
