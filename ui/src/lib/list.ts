/**
 * Move the element at `fromIndex` to `insertIndex` (0..=items.length in the
 * pre-removal array). Returns the original array reference when the move is a
 * no-op or out of range.
 */
export function reorderList<T>(
  items: readonly T[],
  fromIndex: number,
  insertIndex: number,
): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= items.length ||
    insertIndex < 0 ||
    insertIndex > items.length
  ) {
    return [...items];
  }

  const targetIndex = insertIndex > fromIndex ? insertIndex - 1 : insertIndex;
  if (targetIndex === fromIndex) {
    return [...items];
  }

  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return [...items];
  next.splice(targetIndex, 0, moved);
  return next;
}
