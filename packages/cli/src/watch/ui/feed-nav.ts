import { line, span, type Line } from "../frame";
import { pendingFeedTargets, type WatchState } from "../model";

/** The pending-thread notice sits outside the scroll viewport. */
export function offscreenPings(
  state: WatchState,
  now: number,
  ordered: readonly string[],
  visible: readonly string[],
): Line | undefined {
  const { channel, snapshot, cleared } = state;

  if (channel === null || snapshot === null || visible.length === 0) return undefined;

  const first = ordered.indexOf(visible[0] ?? "");
  const last = ordered.indexOf(visible.at(-1) ?? "");

  if (first < 0 || last < first) return undefined;

  const targets = pendingFeedTargets(snapshot, cleared, now, channel.name);

  const pending = new Set(
    (channel.threads ?? []).flatMap(({ root, task }) =>
      targets.has(root.id) || (task !== null && targets.has(task.id)) ? [`thread:${root.id}`] : [],
    ),
  );

  const above = ordered.slice(0, first).filter((key) => pending.has(key)).length;
  const below = ordered.slice(last + 1).filter((key) => pending.has(key)).length;
  const count = above || below;

  if (count === 0) return undefined;

  const location = above > 0 ? "above" : "below";
  const arrow = above > 0 ? "↑" : "↓";
  const noun = count === 1 ? "ping" : "pings";

  return line(span(" "), {
    ...span(`${arrow} ${count} ${noun} ${location}`, "ping"),
    action: { kind: "pings" },
  });
}
