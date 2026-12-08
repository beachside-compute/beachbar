import { age } from "@beachside-internal/beachbar-protocol";

import { cli } from "../naming";
import { cells, clip, flat } from "./cells";
import { blank, fit, line, span, type Line, type Span } from "./frame";
import { activeTasks, pingLabel, pings, type PingKind, type WatchState } from "./model";
import { activityAge, PING_DISPLAY } from "./stacked";

const CONNECTION: Readonly<Record<WatchState["connection"], Span>> = {
  connecting: span("○ connecting", "muted"),
  live: span("● live", "accent"),
  reconnecting: span("○ reconnecting", "warn"),
  "signed-out": span("× signed out", "error"),
};

/** The board's state worth a glance: archived, or a token that expires within a day. */
function boardFlags(state: WatchState, now: number): string {
  const snapshot = state.snapshot;

  if (snapshot === null) return "";

  const flags: string[] = [];

  if (snapshot.status.board.archived) flags.push("archived");

  const expires = snapshot.status.me.tokenExpiresAt;

  if (expires !== null && expires - now < 24 * 3_600_000) {
    flags.push(expires <= now ? "token expired" : `token ends in ${age(now, expires)}`);
  }

  return flags.length === 0 ? "" : ` · ${flags.join(" · ")}`;
}

function header(state: WatchState, now: number, width: number): Line {
  const snapshot = state.snapshot;
  const status = CONNECTION[state.connection];

  const title =
    snapshot === null
      ? "beachbar"
      : `${snapshot.status.board.name} · ${snapshot.status.me.name}${boardFlags(state, now)}`;

  const room = width - cells(status.text) - 1;

  if (room < 4) return line(span(clip(title, width), "heading"));

  const shown = clip(title, room);

  return line(
    span(shown, snapshot === null ? "accent" : "heading"),
    span(" ".repeat(Math.max(1, width - cells(shown) - cells(status.text)))),
    status,
  );
}

/** The signed-out notice, long and short; a function so it follows the command prefix. */
export function signedOut(): readonly [string, string] {
  return [
    `token refused · renew it with ${cli("token renew")}, then restart the tui`,
    "token refused · renew it, then restart",
  ];
}

/** The signed-out notice that fits `width`. */
export function fitSignedOut(width: number): string {
  const [long, short] = signedOut();

  return cells(long) <= width ? long : short;
}

function pingGlyph(kind: PingKind): Span {
  const item = PING_DISPLAY[kind];

  return span(`${item.glyph} `, item.tone);
}

function boardSections(state: WatchState, now: number): Line[] {
  const snapshot = state.snapshot;
  const lines: Line[] = [];

  if (snapshot === null) {
    lines.push(
      line(span(state.error ?? "loading the board…", state.error === null ? "muted" : "error")),
    );

    return lines;
  }

  const found = pings(snapshot, state.cleared, now, true);

  if (found.length > 0 || snapshot.more) {
    lines.push(line(span(`Pings ${pingLabel(snapshot, found.length)}`, "ping")));
    lines.push(
      ...found.map((ping) =>
        line(
          pingGlyph(ping.kind),
          span(`${ping.who} `, "accent"),
          span(`${age(ping.at, now)} `, "muted"),
          span(ping.where === "" ? "" : `${ping.where} `, "muted"),
          span(ping.text),
        ),
      ),
    );

    if (snapshot.more) {
      lines.push(line(span(`  more waiting: read them with ${cli("inbox")}`, "muted")));
    }

    lines.push(blank());
  }

  const tasks = activeTasks(snapshot);
  const taken = tasks.filter((task) => task.state === "taken").length;
  const plus = snapshot.tasksCapped ? "+" : "";

  lines.push(
    line(
      span("Tasks", "heading"),
      span(` ${tasks.length - taken}${plus} open · ${taken}${plus} taken`, "muted"),
    ),
  );

  if (tasks.length === 0) lines.push(line(span("  no open tasks", "muted")));

  lines.push(
    ...tasks.map((task) => {
      const who =
        task.state === "taken"
          ? span(
              `${task.holder ?? "?"}${task.stale ? " stale" : ""} `,
              task.stale ? "warn" : "accent",
            )
          : span(task.assignee === null ? "open " : `for ${task.assignee} `, "muted");

      return line(span(`#${task.id} `, "muted"), who, span(flat(task.brief)));
    }),
  );

  lines.push(blank());
  lines.push(line(span("Activity", "heading")));

  if (state.activity.length === 0) lines.push(line(span("  nothing yet", "muted")));

  lines.push(
    ...state.activity.map((entry) =>
      line(span(`${activityAge(entry.at, now).padStart(4)} `, "muted"), span(entry.text)),
    ),
  );

  return lines;
}

export interface CompactFrame {
  lines: Line[];
}

export function renderCompact(
  state: WatchState,
  now: number,
  width: number,
  height: number,
): CompactFrame {
  const bodyHeight = Math.max(1, height - 2);
  const body = boardSections(state, now).slice(0, bodyHeight);

  while (body.length < bodyHeight) body.push(blank());

  const hint =
    state.connection === "signed-out"
      ? span(fitSignedOut(width), "error")
      : span("? help · ↑↓ ⏎ open · x dismiss · q quit", "muted");

  return {
    lines: [header(state, now, width), ...body, line(hint)].map((entry) => fit(entry, width)),
  };
}
