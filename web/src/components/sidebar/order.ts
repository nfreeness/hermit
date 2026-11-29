/**
 * Place `id` next to an anchor in a container order that may not contain it
 * yet. A null anchor means the top. A missing anchor returns null: the row the
 * line was drawn against vanished (another device archived or removed it), so
 * the drop must abort instead of silently appending to the end. The id is
 * removed first so a drop that started inside the same list cannot duplicate
 * it.
 */
export function insertAtAnchor(
  order: readonly string[],
  id: string,
  anchorId: string | null,
  after: boolean,
): string[] | null {
  const remaining = order.filter((item) => item !== id);
  if (anchorId === null) return [id, ...remaining];
  const target = remaining.indexOf(anchorId);
  if (target < 0) return null;
  remaining.splice(target + (after ? 1 : 0), 0, id);
  return remaining;
}
