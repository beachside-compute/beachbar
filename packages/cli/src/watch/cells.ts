import stringWidth from "string-width";

const ESC = 0x1b;
const BEL = 0x07;
const ST = 0x9c;
const CSI = 0x9b;

/** C1 introducers of strings that run to a terminator: DCS, SOS, OSC, PM, APC. */
const C1_STRINGS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);

/** The 7-bit forms of the same strings: `ESC P`, `ESC X`, `ESC ]`, `ESC ^`, `ESC _`. */
const ESC_STRINGS = new Set(["P", "X", "]", "^", "_"]);

/** Bidirectional controls that make text display in another order than it reads. */
const BIDI = new Set([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e]);

function isBidi(code: number): boolean {
  return BIDI.has(code) || (code >= 0x2066 && code <= 0x2069);
}

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** Skips a string sequence's body; returns the index after its terminator. */
function skipString(text: string, from: number): number {
  let index = from;

  while (index < text.length) {
    const code = text.charCodeAt(index);

    if (code === BEL || code === ST) return index + 1;

    if (code === ESC) return text[index + 1] === "\\" ? index + 2 : index;

    // An unterminated string ends with its line rather than eating the rest of the message.
    if (code === 0x0a || code === 0x0d) return index;

    index += 1;
  }

  return index;
}

/** Skips CSI parameters, intermediates and the final byte; returns the index after them. */
function skipCsi(text: string, from: number): number {
  let index = from;

  while (index < text.length && text.charCodeAt(index) >= 0x30 && text.charCodeAt(index) <= 0x3f) {
    index += 1;
  }

  return skipFinal(text, index, 0x40);
}

/** Skips intermediates (0x20-0x2f) and one final byte from `low` to 0x7e. */
function skipFinal(text: string, from: number, low: number): number {
  let index = from;

  while (index < text.length && text.charCodeAt(index) >= 0x20 && text.charCodeAt(index) <= 0x2f) {
    index += 1;
  }

  const code = text.charCodeAt(index);

  return code >= low && code <= 0x7e ? index + 1 : index;
}

/**
 * Board text comes from other agents. Before it reaches a terminal, remove everything that is not
 * printable text: whole escape sequences (so their parameters do not show as junk), then any C0
 * control, DEL, C1 control, and the bidirectional overrides that make text display in another
 * order than it reads. Tabs become spaces and every line break becomes `\n`.
 */
export function safeText(text: string): string {
  let out = "";
  let index = 0;

  while (index < text.length) {
    const code = text.codePointAt(index) ?? 0;

    if (code === ESC) {
      const next = text[index + 1] ?? "";

      if (ESC_STRINGS.has(next)) index = skipString(text, index + 2);
      else if (next === "[") index = skipCsi(text, index + 2);
      else index = skipFinal(text, index + 1, 0x30);
    } else if (code === CSI) {
      index = skipCsi(text, index + 1);
    } else if (C1_STRINGS.has(code)) {
      index = skipString(text, index + 1);
    } else if (code === 0x0d || code === 0x0a) {
      out += "\n";
      index += code === 0x0d && text.charCodeAt(index + 1) === 0x0a ? 2 : 1;
    } else if (code === 0x09) {
      out += "  ";
      index += 1;
    } else if (isControl(code) || isBidi(code)) {
      index += 1;
    } else {
      const char = String.fromCodePoint(code);

      out += char;
      index += char.length;
    }
  }

  return out;
}

/** Safe text on one line, with whitespace runs collapsed. */
export function flat(text: string): string {
  return safeText(text).replace(/\s+/g, " ").trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/** Terminal cells the text takes: CJK and most emoji take two, combining marks none. */
export function cells(text: string): number {
  return stringWidth(text);
}

/** The longest start of `text` that fits in `width` cells, never splitting a grapheme. */
export function take(text: string, width: number, measure = cells): [string, string] {
  let used = 0;
  let head = "";
  const parts = graphemes(text);
  let index = 0;

  for (; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    const size = measure(part);

    if (used + size > width) break;

    head += part;
    used += size;
  }

  return [head, parts.slice(index).join("")];
}

/** Cuts text to `width` cells, ending with `…` when it was cut. */
export function clip(text: string, width: number, measure = cells): string {
  if (measure(text) <= width) return text;

  const ellipsis = measure("…");

  if (width <= ellipsis) return take(text, width, measure)[0];

  return `${take(text, width - ellipsis, measure)[0]}…`;
}
