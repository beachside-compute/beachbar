import { cells, clip, safeText, take } from "./cells";
import type { WatchCommand } from "./commands";
import type { StyleRole } from "./theme";

export interface Span {
  text: string;
  role: StyleRole;
  background?: StyleRole;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
  stroke?: true;
  action?: WatchCommand | { kind: "reply-link" };
}

/** One screen line. A selected line is drawn in the `selected` style across the full width. */
export interface Line {
  spans: Span[];
  selected: boolean;
  bar?: StyleRole;
  layout?: "rule" | "labeled-rule" | "section";
}

export const span = (text: string, role: StyleRole = "text"): Span => ({ text, role });

export const line = (...spans: Span[]): Line => ({ spans, selected: false });

export const blank = (): Line => ({ ...line(span("")), layout: "section" });

/** Cuts a line's spans to `width` terminal cells, removing control characters on the way. */
export function fit(source: Line, width: number): Line {
  const spans: Span[] = [];
  let room = width;

  for (const part of source.spans) {
    if (room <= 0) break;

    const safe = safeText(part.text).replace(/\n/g, " ");
    const text = cells(safe) > room ? clip(safe, room) : safe;

    spans.push({ ...part, text });
    room -= cells(text);
  }

  return { ...source, spans };
}

export function paneHeader(
  title: string,
  width: number,
  context = "",
  meta = span("", "muted"),
): Line[] {
  const inner = Math.max(0, width - 2);
  const shown = clip(meta.text, inner);
  const available = inner - cells(shown);
  const details = title !== "" && context !== "" ? ` ${context}` : context;

  const label = fit(
    line(span(title, "heading"), span(details, "muted")),
    Math.max(0, available - (shown === "" ? 0 : 1)),
  );

  const filled = label.spans.reduce((sum, part) => sum + cells(part.text), 0);
  const padding = shown === "" ? "" : " ".repeat(Math.max(0, available - filled));

  return [
    line(span(" "), ...label.spans, span(padding), { ...meta, text: shown }),
    { ...line(span("─".repeat(width), "rule")), layout: "rule" },
    blank(),
  ];
}

/**
 * Word-wraps text into lines no wider than `width` cells. A line's leading spaces carry over to
 * the lines it wraps onto, so indented code and lists keep their shape.
 */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];

  for (const paragraph of safeText(text).split("\n")) {
    const indent = (/^ */.exec(paragraph)?.[0] ?? "").slice(0, Math.max(0, Math.floor(width / 2)));
    const room = Math.max(1, width - cells(indent));
    const lines: string[] = [];
    let current = "";

    for (const word of paragraph.split(/\s+/)) {
      if (word === "") continue;

      if (current === "") {
        current = word;
      } else if (cells(current) + 1 + cells(word) <= room) {
        current = `${current} ${word}`;
      } else {
        lines.push(current);
        current = word;
      }

      while (cells(current) > room) {
        const [head, rest] = take(current, room);

        // A grapheme wider than the room still has to go somewhere.
        if (head === "") {
          const [one, after] = take(current, 2);

          lines.push(one);
          current = after;
        } else {
          lines.push(head);
          current = rest;
        }
      }
    }

    lines.push(current);
    out.push(...lines.map((entry) => (entry === "" ? "" : `${indent}${entry}`)));
  }

  return out;
}
