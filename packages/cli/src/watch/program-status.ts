import type { Environment } from "../config";

/**
 * Program Status Protocol (OSC 7501) reports, so Rex and Herdr can show the watch's state on its
 * tab and in the session picker: `ESC ] 7501 ; state=blocked:id=beachbar:app=beachbar:msg=<base64> ESC \`.
 *
 * Reports go only to a terminal, and by default only inside Rex (`REX_SESSION`) or a herdr-core
 * terminal (`HC_TERMINAL_ID`). `BEACHBAR_PROGRAM_STATUS=on|off` overrides that.
 */
export type ProgramState = "idle" | "working" | "done" | "blocked" | "error";

/** `board` is the board's id: each board gets its own Rex record. */
export type StatusReporter = (
  state: ProgramState,
  message: string,
  board?: string,
  title?: string,
) => void;

/** The protocol allows 2048 decoded bytes; a tab shows one short line. */
const MAX_MESSAGE_BYTES = 512;
const MAX_TITLE_BYTES = 192;

/**
 * Rex keys records by id, so a program in the same session reporting its root never replaces
 * ours, and watches of two boards in one session keep a record each.
 */
function rexRecord(board: string | undefined): string {
  const safe = (board ?? "").replace(/[^A-Za-z0-9_-]/g, "");

  return safe === "" ? "beachbar" : `beachbar-${safe}`;
}

export function programStatus(
  env: Environment,
  terminal: boolean,
  write: (text: string) => void,
): StatusReporter | null {
  const setting = env.BEACHBAR_PROGRAM_STATUS?.toLowerCase();
  const rex = (env.REX_SESSION ?? "") !== "";
  const herdr = (env.HC_TERMINAL_ID ?? "") !== "";
  const wanted = setting === "on" || (setting !== "off" && (rex || herdr));

  if (!wanted || !terminal) return null;

  let last = "";
  let lastId: string | null = null;
  let lastTitle = "";

  return (state, message, board, title) => {
    const id = rex ? rexRecord(board) : null;
    const name = rex && title !== undefined ? oneLine(title, MAX_TITLE_BYTES) : "";
    const report = sequence(state, message, id, name);

    if (report === last) return;

    // Replace the startup record when the board's ID becomes available.
    if (lastId !== null && id !== lastId) write(`\x1b]7501;state=clear:id=${lastId}\x1b\\`);

    if (name !== "" && name !== lastTitle) write(`\x1b]2;${name}\x1b\\`);

    lastId = id;
    lastTitle = name;
    last = report;
    write(report);
  };
}

export function sequence(
  state: ProgramState,
  message: string,
  id: string | null,
  title = "",
): string {
  const record = id === null ? "" : `:id=${id}`;
  const label = title === "" ? "" : `:title=${encode(title, MAX_TITLE_BYTES)}`;

  return `\x1b]7501;state=${state}${record}:app=beachbar${label}:msg=${encode(message, MAX_MESSAGE_BYTES)}\x1b\\`;
}

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** A control character would make the terminal drop the report. */
function oneLine(message: string, limit: number): string {
  const text = Array.from(message, (char) => (isControl(char.codePointAt(0) ?? 0) ? " " : char))
    .join("")
    .trim();

  let bytes = Buffer.from(text, "utf8");

  if (bytes.length > limit) {
    let end = limit;

    // Cut on a code point boundary so the decoded text stays valid UTF-8.
    while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;

    bytes = bytes.subarray(0, end);
  }

  return bytes.toString("utf8");
}

function encode(text: string, limit: number): string {
  return Buffer.from(oneLine(text, limit), "utf8").toString("base64");
}
