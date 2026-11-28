export const SIDEBAR_WIDTH = 30;
export const THREAD_WIDTH = 56;

export type WatchLayout = "narrow" | "wide" | "split";

export function layoutFor(width: number): WatchLayout {
  if (width >= 150) return "split";

  return width >= 100 ? "wide" : "narrow";
}

/** Keeps the selected row in a window without scrolling farther than necessary. */
export function windowStart(start: number, index: number, size: number, total: number): number {
  let first = start;

  if (index < first) first = index;

  if (index >= first + size) first = index - size + 1;

  return Math.max(0, Math.min(first, Math.max(0, total - size)));
}
