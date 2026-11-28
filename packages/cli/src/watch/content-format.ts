import { type Message, baseOf } from "@beachside-internal/beachbar-protocol";

import { cells, clip, flat, safeText, take } from "./cells";
import { type Line, type Span, line, span, wrap } from "./frame";
import type { StyleRole } from "./theme";

const clockFormat = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const dayFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
});

const shortDateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

export function clock(at: number, now = at): string {
  const time = clockFormat.format(at);

  if (!dayChanged(at, now)) return time;

  const date = dayName(at, now) === "Yesterday" ? "Yesterday" : shortDateFormat.format(at);

  return `${date} ${time}`;
}

function localDate(at: number): number {
  const date = new Date(at);

  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function dayChanged(previous: number | null, next: number): boolean {
  return previous === null || localDate(previous) !== localDate(next);
}

export function dayName(at: number, now: number): string {
  const date = localDate(at);

  if (date === localDate(now)) return "Today";

  const yesterday = new Date(now);

  yesterday.setDate(yesterday.getDate() - 1);

  return date === localDate(yesterday.getTime()) ? "Yesterday" : dayFormat.format(at);
}

export function rule(
  title: string,
  width: number,
  role: StyleRole = "heading",
  right = false,
): Line {
  const shown = clip(title, Math.max(0, width - 2));
  const room = Math.max(0, width - cells(shown) - 2);
  const before = right ? room : Math.floor(room / 2);
  const after = room - before;
  const stroke = role === "ping" ? role : "rule";

  return {
    ...line(
      { ...span("─".repeat(before), stroke), stroke: true },
      span(shown === "" ? "" : right ? ` ${shown}` : ` ${shown} `, role),
      { ...span("─".repeat(after), stroke), stroke: true },
    ),
    layout: "labeled-rule",
  };
}

export function author(name: string, viewer: string): Span[] {
  const safe = flat(name);
  const base = baseOf(safe);
  const role = name === viewer ? "accent" : "heading";

  return base === safe
    ? [span(safe, role)]
    : [span(safe.slice(base.length + 1), role), span(` via ${base}`, "muted")];
}

export function authorLine(
  message: Message,
  viewer: string,
  width: number,
  now = message.createdAt,
): Line {
  const [name, via] = author(message.author, viewer);
  const time = clock(message.createdAt, now);

  const tag =
    message.role === "owner" || (message.role === "lead" && message.author !== "lead")
      ? ` ${message.role.toUpperCase()} `
      : "";

  const available = Math.max(0, width - cells(time) - (tag === "" ? 2 : cells(tag) + 1));
  const display = name === undefined ? [] : [span(clip(name.text, available), name.role)];

  if (via !== undefined && name !== undefined && cells(name.text) < available) {
    display.push(span(clip(via.text, available - cells(name.text)), via.role));
  }

  if (tag !== "") display.push(span(tag, "chip"), span(" "));
  else display.push(span("  "));

  return line(...display, span(time, "muted"));
}

interface InlineRange {
  start: number;
  end: number;
  role: StyleRole;
}

function inlineSpans(text: string, viewer: string) {
  const ranges: InlineRange[] = [];

  const syntax =
    /`([^`]+)`|(?<![\w@./-])@([a-z0-9][a-z0-9._-]{0,47}(?:\/[a-z0-9][a-z0-9-]{0,31})?)/gu;

  let plain = "";
  let cursor = 0;

  for (const match of text.matchAll(syntax)) {
    const [raw, code, mention] = match;
    const target = mention?.replace(/[._-]+$/, "");

    plain += text.slice(cursor, match.index);

    const start = plain.length;

    plain += code ?? raw;
    ranges.push({
      start,
      end: target === undefined ? plain.length : start + target.length + 1,
      role: code === undefined ? (target === viewer ? "mention" : "accent") : "code",
    });
    cursor = match.index + raw.length;
  }

  return { plain: plain + text.slice(cursor), ranges };
}

export function plainSummary(text: string): string {
  return inlineSpans(flat(text), "").plain;
}

function styledSlice(
  plain: string,
  ranges: InlineRange[],
  start: number,
  end: number,
  base: StyleRole,
): Span[] {
  const spans: Span[] = [];
  let cursor = start;

  for (const { start: from, end: to, role } of ranges) {
    if (to <= cursor) continue;

    if (from >= end) break;

    if (from > cursor) spans.push(span(plain.slice(cursor, from), base));

    cursor = Math.min(to, end);
    spans.push(span(plain.slice(Math.max(start, from), cursor), role));
  }

  if (cursor < end) spans.push(span(plain.slice(cursor, end), base));

  return spans;
}

/** Use the same cell wrapping as plain text while preserving inline roles across wrapped lines. */
export function bodyLines(
  body: string,
  viewer: string,
  width: number,
  role: StyleRole = "text",
  limit = Infinity,
): Line[] {
  const lines: Line[] = [];
  const available = Math.max(1, width);

  for (const paragraph of safeText(body).split("\n")) {
    const indent = /^ */.exec(paragraph)?.[0] ?? "";
    const normalized = paragraph.trim().replace(/\s+/g, " ");
    const { plain, ranges } = inlineSpans(normalized, viewer);
    let offset = 0;

    for (const wrapped of wrap(indent + plain, available)) {
      if (lines.length === limit) {
        const last = lines.at(-1);

        if (last !== undefined) {
          const room = available - cells("…");
          const spans: Span[] = [];
          let used = 0;

          for (const part of last.spans) {
            const next = cells(part.text);

            if (used + next > room) {
              const [head] = take(part.text, Math.max(0, room - used));

              spans.push(span(head, part.role));
              break;
            }

            spans.push(part);
            used += next;
          }

          last.spans = [...spans, span("…", role)];
        }

        return lines;
      }

      const leading = /^ */.exec(wrapped)?.[0] ?? "";
      const text = wrapped.slice(leading.length);
      const from = plain.indexOf(text, offset);
      const end = from + text.length;

      lines.push(
        from < 0
          ? line(span(wrapped, role))
          : line(span(leading, role), ...styledSlice(plain, ranges, from, end, role)),
      );
      offset = Math.max(offset, end);
    }
  }

  return lines;
}

export function messageBody(message: Message, viewer: string, width: number): Line[] {
  return message.deleted
    ? [line(span("(deleted)", "muted"))]
    : bodyLines(message.body, viewer, width);
}

export function resultRole(note: string): StyleRole {
  const path = /^(?:\.{0,2}\/)?[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*$/u;
  const hasSeparator = note.includes("/") || /\.[\p{L}\p{N}]+$/u.test(note);

  return hasSeparator && path.test(note) ? "code" : "text";
}
