import type { Item } from "./types";

export const ITEM_DRAG_TYPE = "application/x-autovideos-item";

/** True while the drag in progress is a playlist row (not an external URL/file drop). */
export const isItemDrag = (dt: { types: ArrayLike<string> | readonly string[] }): boolean =>
  Array.from(dt.types as ArrayLike<string>).includes(ITEM_DRAG_TYPE);

/** Move `id` next to `targetId` (before it, or after it). Unknown ids or a self-drop return the list unchanged. */
export function moveItem(items: Item[], id: string, targetId: string, after: boolean): Item[] {
  if (id === targetId) return items;
  const from = items.findIndex((i) => i.id === id);
  if (from < 0 || !items.some((i) => i.id === targetId)) return items;
  const rest = items.filter((i) => i.id !== id);
  const at = rest.findIndex((i) => i.id === targetId) + (after ? 1 : 0);
  return [...rest.slice(0, at), items[from], ...rest.slice(at)];
}
