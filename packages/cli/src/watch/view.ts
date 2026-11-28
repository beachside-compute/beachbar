import { renderCompact } from "./compact";
import { safeText } from "./cells";
import type { WatchState } from "./model";
import type { Frame } from "./ui/presentation";

export type { Frame } from "./ui/presentation";

/** The compact output used by `watch --once`. */
export function render(state: WatchState, now: number, width: number, height: number) {
  return renderCompact(state, now, width, height);
}

export function frameText(frame: Frame): string {
  return frame.lines
    .map((row) =>
      row.spans
        .map((part) => safeText(part.text))
        .join("")
        .replace(/\n/g, " ")
        .trimEnd(),
    )
    .join("\n");
}
