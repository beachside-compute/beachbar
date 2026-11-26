import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Agent,
  BoardEvent,
  Message,
  Status,
  Task,
  Thread,
  ThreadSummary,
} from "@beachside-internal/beachbar-protocol";

import stringWidth from "string-width";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import { cells, safeText } from "../src/watch/cells";
import { type WatchSource, WatchController } from "../src/watch/controller";
import { watchOnce } from "../src/watch/run";
import { programStatus, sequence } from "../src/watch/program-status";
import { BUILT_IN_THEMES, loadTheme } from "../src/watch/theme";
import { pingCount, rows } from "../src/watch/model";
import { frameText, wrap } from "../src/watch/view";

const NOW = 1_800_000_000_000;

const MINUTE = 60_000;

function message(id: number, author: string, body: string, root: number | null = null): Message {
  return {
    id,
    channel: "general",
    root,
    author,
    role: "worker",
    kind: "note",
    body,
    createdAt: NOW - 5 * MINUTE,
    deleted: false,
  };
}

function task(id: number, state: Task["state"], brief: string, holder: string | null = null): Task {
  return {
    id,
    channel: "general",
    state,
    brief,
    createdBy: "owner",
    assignee: null,
    holder,
    takenAt: holder === null ? null : NOW - 30 * MINUTE,
    settledAt: null,
    note: null,
    stale: false,
    replies: 0,
  };
}

function status(staleMinutes = 15): Status {
  return {
    board: {
      id: "b_test",
      name: "fix-auth",
      archived: false,
      settings: {
        staleMinutes,
        workerTasks: false,
        guard: { mode: "off", checks: ["secret"], threshold: 0.7, onError: "allow" },
      },
    },
    me: { name: "lead", role: "lead", tokenExpiresAt: null, status: null },
    holding: [],
    assigned: [],
    pending: 1,
    openTasks: 1,
    cursor: 10,
  };
}

const mention: BoardEvent = {
  seq: 9,
  ts: NOW - 2 * MINUTE,
  type: "message.posted",
  actor: "worker-1",
  channel: "general",
  message: message(7, "worker-1", "@lead should the limiter be per route?", 4),
  task: null,
  detail: null,
  reason: "mention",
};

class FakeSource implements WatchSource {
  statusValue = status();

  agentsValue: Agent[] = [
    {
      name: "worker-1",
      role: "worker",
      presence: "online",
      lastSeen: NOW - MINUTE,
      status: "on #4",
      holding: [4],
    },
  ];

  pending: BoardEvent[] = [mention];

  opened: number[] = [];

  peeks: boolean[] = [];

  async status(): Promise<Status> {
    this.statusCalls += 1;

    if (this.refuse) throw new BoardError("UNAUTHORIZED", "token_expired", "The token expired.");

    return this.statusValue;
  }

  async tasks(state: string): Promise<Task[]> {
    return state === "open"
      ? [task(5, "open", "Write the docs for the limiter")]
      : [task(4, "taken", "Add a rate limiter to apps/api/checkout", "worker-1")];
  }

  async agents(): Promise<Agent[]> {
    if (this.failAgents) throw new BoardError("UNAVAILABLE", "flaky", "agents read failed");

    return this.agentsValue;
  }

  async agentMessages(_author: string, _before: number | null): Promise<Message[]> {
    return [];
  }

  async channels(): ReturnType<WatchSource["channels"]> {
    return [{ name: "general", visibility: "open", createdBy: "owner", members: [] }];
  }

  async threads(_channel?: string | null): Promise<ThreadSummary[]> {
    this.threadCalls += 1;

    return [
      {
        root: message(4, "owner", "Add a rate limiter"),
        task: null,
        replies: 1,
        lastAt: NOW - 4 * MINUTE,
      },
    ];
  }

  more = false;

  limits: (number | undefined)[] = [];

  statusCalls = 0;

  threadCalls = 0;

  failAgents = false;

  refuse = false;

  threadDelay: Promise<void> | null = null;

  async inbox(peek: boolean, _wait: number, limit?: number) {
    this.peeks.push(peek);
    this.limits.push(limit);

    return { events: this.pending, cursor: 10, more: this.more };
  }

  async thread(id: number): Promise<Thread> {
    this.opened.push(id);

    if (this.threadDelay !== null) await this.threadDelay;

    return {
      root: message(id, "owner", "Add a rate limiter to apps/api/checkout. Done when tests pass."),
      task: task(id, "taken", "Add a rate limiter", "worker-1"),
      replies: [message(7, "worker-1", "@lead should the limiter be per route?", id)],
    };
  }
}

async function loaded(source = new FakeSource(), compact = true) {
  const controller = new WatchController(source, { now: () => NOW, debounceMs: 0, compact });

  await controller.load();
  controller.connection("live");

  return { controller, source };
}

describe("beachbar watch", () => {
  test("the board screen fits 40 columns: header, pings, tasks, activity and hints", async () => {
    const { controller } = await loaded();
    const text = frameText(controller.frame(40, 16));
    const lines = text.split("\n");

    expect(lines).toHaveLength(16);
    expect(lines.every((entry) => stringWidth(entry) <= 40)).toBe(true);
    expect(lines[0]).toStartWith("fix-auth · lead");
    expect(lines[0]).toEndWith("● live");
    expect(text).toContain("Pings 1");
    expect(text).toContain("@ worker-1 2m #general @lead should");
    expect(text).toContain("Tasks 1 open · 1 taken");
    expect(text).toContain("#4 worker-1 Add a rate limiter");
    expect(text).toContain("Activity");
    expect(lines[15]).toBe("? help · ↑↓ ⏎ open · x dismiss · q quit");
  });

  test("help explains ping symbols, scrolls in a short pane, and preserves the selection", async () => {
    const { controller } = await loaded();
    const selected = controller.frame(24, 9).selection;

    await controller.key("?");

    const help = frameText(controller.frame(24, 9));

    expect(help).toContain("Watch help");
    expect(help).toContain("Keys");
    expect(help).toContain("↑↓ / j k  Move");

    await controller.key("pagedown");
    await controller.key("down");
    await controller.key("down");

    const legend = frameText(controller.frame(40, 16));

    expect(legend).toContain("@ Mention");
    expect(legend).toContain("» Direct message");
    expect(legend).toContain("↩ Thread reply");
    expect(legend).toContain("# Task update");
    expect(await controller.key("x")).toBe("none");

    await controller.key("escape");

    expect(controller.frame(24, 9).selection).toEqual(selected);
    expect(controller.state.cleared.size).toBe(0);
  });

  test("never advances the viewer's inbox", async () => {
    const { source } = await loaded();

    expect(source.peeks).toEqual([true]);
  });

  test("Enter opens the thread and Esc returns to the same waiting ping", async () => {
    const { controller, source } = await loaded();
    const before = controller.frame(40, 20).selection;

    let arrive: () => void = () => {};

    source.threadDelay = new Promise((resolve) => {
      arrive = resolve;
    });

    expect(await controller.key("return")).toBe("redraw");
    expect(frameText(controller.frame(40, 20))).toContain("loading #4…");
    arrive();
    await controller.opened();
    expect(source.opened).toEqual([4]);

    const thread = frameText(controller.frame(40, 20));

    expect(thread).toContain("#4 #general · task taken by worker-1");
    expect(thread).toContain("esc back");

    await controller.key("escape");

    const board = controller.frame(40, 20);

    expect(frameText(board)).toContain("Pings 1");
    expect(board.selection).toEqual(before);
    expect(controller.tabStatus()).toMatchObject({
      state: "blocked",
      message: "fix-auth: 1 ping",
    });
  });

  test("opening a thread by ID returns to the board without dismissing its ping", async () => {
    const { controller, source } = await loaded();

    expect(controller.openThread(4)).toBe("redraw");
    await controller.opened();
    expect(source.opened).toEqual([4]);
    expect(frameText(controller.frame(40, 20))).toContain("#4 #general");

    await controller.key("escape");
    expect(frameText(controller.frame(40, 20))).toContain("Pings 1");
  });

  test("the cursor moves over tasks and activity, and q quits", async () => {
    const { controller, source } = await loaded();

    await controller.key("down");
    await controller.key("return");

    expect(source.opened).toEqual([4]);
    expect(await controller.key("q")).toBe("quit");
  });

  test("agents and channels are views of their own", async () => {
    const { controller } = await loaded();

    await controller.key("a");
    expect(frameText(controller.frame(40, 10))).toContain("● worker-1 worker · 1m · #4");

    await controller.key("c");
    expect(frameText(controller.frame(40, 10))).toContain("#general");
  });

  test("with takeover off, a silent holder's task becomes a ping", async () => {
    const source = new FakeSource();

    source.statusValue = status(0);
    source.pending = [];
    source.agentsValue = [{ ...source.agentsValue[0]!, lastSeen: NOW - 40 * MINUTE }];

    const { controller } = await loaded(source);
    const text = frameText(controller.frame(40, 16));

    expect(text).toContain("~ worker-1 40m #general task #4");
    expect(controller.tabStatus()).toMatchObject({ state: "blocked", message: "fix-auth: 1 ping" });
  });

  test("live events join the activity list, newest first", async () => {
    const { controller } = await loaded();

    await controller.events([
      {
        ...mention,
        seq: 11,
        ts: NOW,
        reason: "all",
        message: message(8, "worker-2", "branch pushed"),
      },
    ]);

    const text = frameText(controller.frame(60, 20));

    expect(text.indexOf("worker-2 #general: branch pushed")).toBeLessThan(
      text.indexOf("owner #general: Add a rate limiter"),
    );
  });

  test("redrawing Activity only changes ages at bucket boundaries", async () => {
    let now = NOW;
    const controller = new WatchController(new FakeSource(), { now: () => now, compact: true });

    await controller.load();
    controller.state.activity = [{ key: "test", at: NOW, target: null, text: "activity to age" }];

    for (const [seconds, label] of [
      [0, "<1m"],
      [45, "<1m"],
      [60, "<5m"],
      [300, "<15m"],
      [900, "<1h"],
      [3600, "<4h"],
      [14400, "<1d"],
      [86400, "1d"],
    ] as const) {
      now = NOW + 1000 * seconds;
      await controller.key("up");
      expect(frameText(controller.frame(40, 16))).toContain(`${label} activity to age`);
    }
  });

  test("wrap keeps words whole and splits only words longer than the width", () => {
    expect(wrap("a rate limiter per route", 10)).toEqual(["a rate", "limiter", "per route"]);
    expect(wrap("abcdefghijkl", 5)).toEqual(["abcde", "fghij", "kl"]);
  });
});

function posted(seq: number, body: string, extra: Partial<BoardEvent> = {}): BoardEvent {
  return {
    ...mention,
    seq,
    ts: NOW - seq * 1000,
    message: message(100 + seq, "worker-1", body, 4),
    ...extra,
  };
}

const RLO = String.fromCodePoint(0x202e);

const PDF = String.fromCodePoint(0x202c);

const HOSTILE = `\x1b]52;c;ZXZpbA==\x07grab \x1b[2J\x9b31mred ${RLO}evil${PDF} done\r\nnext`;

function clean(text: string): void {
  const bad = Array.from(text).filter((char) => {
    const code = char.codePointAt(0) ?? 0;

    return (
      (code < 0x20 && code !== 0x0a) ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    );
  });

  expect(bad).toEqual([]);
}

describe("beachbar watch: hostile and wide text", () => {
  test("control characters, C1 and bidi overrides never reach the frame", async () => {
    const source = new FakeSource();

    source.pending = [posted(9, HOSTILE)];
    source.agentsValue = [{ ...source.agentsValue[0]!, status: "\x1b[31mred status" }];

    const { controller } = await loaded(source);
    const board = frameText(controller.frame(80, 16));

    clean(board);
    expect(board).toContain("grab red evil done next");

    await controller.key("a");
    clean(frameText(controller.frame(80, 10)));

    expect(safeText(HOSTILE)).toBe("grab red evil done\nnext");
  });

  test("a thread body with escapes is cleaned and keeps its line breaks", async () => {
    const source = new FakeSource();

    source.thread = async (id) => ({
      root: { ...message(id, "owner", `line one\x1b[1A\r\nline two\x07`), deleted: false },
      task: null,
      replies: [{ ...message(8, "worker-1", "secret", id), deleted: true }],
    });

    const { controller } = await loaded(source);

    await controller.key("return");
    await controller.opened();

    const text = frameText(controller.frame(40, 20));

    clean(text);
    expect(text).toContain("  line one\n  line two");
    expect(text).toContain("(deleted)");
    expect(text).not.toContain("secret");
  });

  test("widths are terminal cells: CJK, emoji, ZWJ sequences and combining marks", async () => {
    const source = new FakeSource();

    source.pending = [
      posted(9, "漢字のテストです。とても長いメッセージがここに続きます"),
      posted(8, "👩‍💻👩‍💻👩‍💻 deploying 🚀🚀🚀 now with café and é marks"),
    ];

    const { controller } = await loaded(source);

    for (const width of [40, 23, 12]) {
      const lines = frameText(controller.frame(width, 16)).split("\n");

      expect(lines.every((entry) => stringWidth(entry) <= width)).toBe(true);
      // A ZWJ sequence is never cut in half.
      expect(lines.join("").includes("‍…")).toBe(false);
    }

    expect(cells("漢字")).toBe(4);
    expect(cells("é")).toBe(1);
    expect(cells("👩‍💻")).toBe(2);
    expect(wrap("漢字漢字漢字", 5)).toEqual(["漢字", "漢字", "漢字"]);
    expect(wrap("👩‍💻👩‍💻👩‍💻", 4)).toEqual(["👩‍💻👩‍💻", "👩‍💻"]);
  });

  test("wrapping keeps a line's indentation", () => {
    expect(wrap("list:\n    one two three four", 12)).toEqual([
      "list:",
      "    one two",
      "    three",
      "    four",
    ]);
  });

  test("a frame narrower than 10 columns still fits", async () => {
    const { controller } = await loaded();

    for (const width of [1, 5, 9]) {
      const lines = frameText(controller.frame(width, 8)).split("\n");

      expect(lines).toHaveLength(8);
      expect(lines.every((entry) => stringWidth(entry) <= width)).toBe(true);
    }
  });
});

describe("beachbar watch: pings and selection", () => {
  test("reads up to 200 inbox events and shows them all", async () => {
    const source = new FakeSource();

    source.pending = Array.from({ length: 60 }, (_, index) => posted(index + 1, `ping ${index}`));

    const { controller } = await loaded(source);

    expect(source.limits).toEqual([200]);
    expect(frameText(controller.frame(40, 100))).toContain("Pings 60");
    expect(controller.tabStatus()).toMatchObject({
      state: "blocked",
      message: "fix-auth: 60 pings",
    });
  });

  test("an inbox with more than one read says so and stays blocked", async () => {
    const source = new FakeSource();

    source.pending = [];
    source.more = true;

    const { controller } = await loaded(source);
    const text = frameText(controller.frame(60, 20));

    expect(text).toContain("Pings 0+");
    expect(text).toContain("more waiting");
    expect(controller.tabStatus()).toMatchObject({
      state: "blocked",
      message: "fix-auth: 0+ pings",
    });
  });

  test("row keys are namespaced, so a ping and an activity entry for one event differ", async () => {
    const { controller } = await loaded();

    await controller.events([
      posted(9, "@lead should the limiter be per route?", { reason: "all" }),
    ]);

    const keys = rows(controller.state, NOW).map((row) => row.key);

    expect(keys).toContain("ping:e9");
    expect(keys).toContain("activity:e9");
    expect(keys).toContain("task:4");
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("the cursor stays on its row when a ping arrives above it", async () => {
    const source = new FakeSource();
    const { controller } = await loaded(source);

    await controller.key("down");
    controller.frame(40, 30);
    expect(controller.state.selected).toBe("task:4");

    source.pending = [posted(12, "a new ping"), mention];
    await controller.load();

    const frame = controller.frame(40, 30);
    const selected = frame.lines.find((entry) => entry.selected);

    expect(controller.state.selected).toBe("task:4");
    expect(selected?.spans.map((part) => part.text).join("")).toContain("#4 worker-1");
  });

  test("when the selected row goes away the cursor moves to its neighbour", async () => {
    const source = new FakeSource();
    const { controller } = await loaded(source);

    controller.frame(40, 30);
    expect(controller.state.selected).toBe("ping:e9");

    source.pending = [];
    await controller.load();
    controller.frame(40, 30);

    expect(controller.state.selected).toBe("task:4");
  });

  test("x is required to dismiss a ping even when there is no thread", async () => {
    const source = new FakeSource();

    source.pending = [
      {
        ...mention,
        seq: 20,
        ts: NOW,
        type: "guard.unavailable",
        message: null,
        task: null,
        reason: "all",
      },
      mention,
    ];

    const { controller } = await loaded(source);

    expect(rows(controller.state, NOW)[0]?.target).toBeNull();
    expect(await controller.key("return")).toBe("none");
    expect(source.opened).toEqual([]);
    expect(pingCount(controller.state, NOW)).toBe(2);

    expect(await controller.key("x")).toBe("redraw");
    expect(pingCount(controller.state, NOW)).toBe(1);
    controller.frame(40, 30);
    expect(await controller.key("x")).toBe("redraw");
    expect(pingCount(controller.state, NOW)).toBe(0);
    expect(source.opened).toEqual([]);
  });
});

describe("beachbar watch: loading", () => {
  test("loads run one at a time, and calls during one queue a single re-read", async () => {
    const source = new FakeSource();
    const controller = new WatchController(source, { now: () => NOW, debounceMs: 0 });

    await Promise.all([controller.load(), controller.load(), controller.load()]);

    expect(source.statusCalls).toBe(2);
  });

  test("threads are read only to seed activity, and live events stop any reseed", async () => {
    const { controller, source } = await loaded();

    await controller.events([posted(30, "live one", { reason: "all" })]);
    await controller.load();

    expect(source.threadCalls).toBe(1);
    expect(controller.state.activity[0]?.text).toContain("live one");
  });

  test("a burst of live events reads the board once", async () => {
    const source = new FakeSource();
    const controller = new WatchController(source, { now: () => NOW, debounceMs: 20 });

    await controller.load();

    const before = source.statusCalls;

    await Promise.all([
      controller.events([posted(31, "a", { reason: "all" })]),
      controller.events([posted(32, "b", { reason: "all" })]),
      controller.events([posted(33, "c", { reason: "all" })]),
    ]);

    expect(source.statusCalls - before).toBe(1);
    expect(controller.state.activity.slice(0, 3).map((entry) => entry.key)).toEqual([
      "activity:e33",
      "activity:e32",
      "activity:e31",
    ]);
  });

  test("one failed read keeps the rest of the board and shows the error", async () => {
    const source = new FakeSource();
    const { controller } = await loaded(source);

    source.failAgents = true;
    await controller.load();

    const text = frameText(controller.frame(40, 16));

    expect(controller.state.snapshot?.agents).toHaveLength(1);
    expect(text).toContain("Tasks 1 open · 1 taken");
    expect(text.split("\n").at(-1)).toBe("agents read failed");
  });

  test("a thread that arrives after the viewer left is dropped", async () => {
    const source = new FakeSource();
    const { controller } = await loaded(source);
    let arrive: () => void = () => {};

    source.threadDelay = new Promise((resolve) => {
      arrive = resolve;
    });

    await controller.key("return");
    await controller.key("escape");
    arrive();
    await controller.opened();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(controller.state.screen).toBe("board");
    expect(controller.state.thread).toBeNull();
  });

  test("a refused token signs the watch out for good", async () => {
    const source = new FakeSource();
    const { controller } = await loaded(source);

    source.refuse = true;
    await controller.load();

    expect(controller.state.connection).toBe("signed-out");

    const calls = source.statusCalls;

    await controller.load();
    controller.connection("live");

    expect(source.statusCalls).toBe(calls);
    expect(controller.state.connection).toBe("signed-out");
    expect(frameText(controller.frame(40, 8)).split("\n").at(-1)).toBe(
      "token refused · renew it, then restart",
    );
    expect(frameText(controller.frame(40, 8))).toContain("× signed out");
    expect(controller.tabStatus().state).toBe("error");
  });

  test("the header shows an archived board and a token about to expire", async () => {
    const source = new FakeSource();

    source.statusValue = {
      ...status(),
      board: { ...status().board, archived: true },
      me: { ...status().me, tokenExpiresAt: NOW + 2 * 3_600_000 },
    };

    const { controller } = await loaded(source);
    const header = frameText(controller.frame(80, 8)).split("\n")[0] ?? "";

    expect(header).toContain("archived");
    expect(header).toContain("token ends in 2h");
    expect(frameText(controller.frame(30, 8)).split("\n")[0]).toEndWith("● live");
  });

  test("a full task read shows a plus", async () => {
    const source = new FakeSource();

    source.tasks = async (state: string) =>
      state === "open"
        ? Array.from({ length: 100 }, (_, index) => task(index + 10, "open", "busy"))
        : [];

    const { controller } = await loaded(source);

    expect(frameText(controller.frame(40, 10))).toContain("Tasks 100+ open · 0+ taken");
  });
});

describe("beachbar watch --once", () => {
  test("draws one 40-column frame", async () => {
    const text = await watchOnce(new FakeSource());
    const lines = text.split("\n");

    expect(lines[0]).toStartWith("fix-auth · lead");
    expect(lines.every((entry) => stringWidth(entry) <= 40)).toBe(true);
    expect(lines.at(-1)).toBe("? help · ↑↓ ⏎ open · x dismiss · q quit");
  });

  test("keeps the board's error code", async () => {
    const source = new FakeSource();

    source.refuse = true;

    const failure = await watchOnce(source).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(BoardError);
    expect(failure instanceof BoardError ? failure.code : null).toBe("UNAUTHORIZED");
  });
});

describe("themes", () => {
  const env = {
    BEACHBAR_CONFIG: join(mkdtempSync(join(tmpdir(), "beachbar-theme-")), "config.json"),
  };

  test("the default follows the terminal: palette slots and default colours only", () => {
    const theme = loadTheme(null, env);

    expect(theme.name).toBe("terminal");
    expect(theme.styles.text).toEqual({
      fg: "default",
      bg: "default",
      bold: false,
      dim: false,
      reverse: false,
    });
    expect(theme.styles.accent.fg).toBe(4);
  });

  test("a theme file extends a built-in and changes only what it names", () => {
    const dir = join(env.BEACHBAR_CONFIG, "..", "themes");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "reef.json"),
      JSON.stringify({ extends: "tide", styles: { accent: { fg: "#ff8800" } } }),
    );

    const theme = loadTheme("reef", env);

    expect(theme.styles.accent).toEqual({
      fg: "#ff8800",
      bg: "#14202b",
      bold: true,
      dim: false,
      reverse: false,
    });
    expect(theme.styles.text.fg).toBe("#d8dee9");
  });

  test("loads the additional palettes and keeps Mono monochrome", () => {
    expect(BUILT_IN_THEMES).toEqual([
      "terminal",
      "mono",
      "tide",
      "sand",
      "catppuccin-mocha",
      "catppuccin-latte",
      "tokyo-night",
      "gruvbox-dark",
      "nord",
      "dracula",
      "one-dark",
      "solarized-dark",
      "solarized-light",
    ]);

    for (const name of BUILT_IN_THEMES) {
      const theme = loadTheme(name, env);

      expect(theme.name).toBe(name);
      expect(theme.styles.positive.bold).toBe(true);
      expect(theme.styles.info.bold).toBe(true);

      if (name !== "mono") continue;

      expect(
        Object.values(theme.styles).every(
          (style) => style.fg === "default" && style.bg === "default",
        ),
      ).toBe(true);
    }
  });

  test("an unknown theme names the built-ins", () => {
    expect(() => loadTheme("nope", env)).toThrow("No theme named nope");
  });

  test("theme files are strict, small and regular, and errors never echo their contents", () => {
    const dir = join(env.BEACHBAR_CONFIG, "..", "themes");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "typo.json"),
      JSON.stringify({ styles: { accent: { colour: "s3cret" } } }),
    );
    writeFileSync(join(dir, "big.json"), " ".repeat(70 * 1024));
    writeFileSync(join(dir, "broken.json"), "{ s3cret");
    mkdirSync(join(dir, "folder.json"));

    const message = (name: string): string => {
      try {
        loadTheme(name, env);
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause);
      }

      return "loaded";
    };

    expect(message("typo")).toContain("styles.accent has a key a theme does not use");
    expect(message("big")).toContain("over 64 KiB");
    expect(message("broken")).toContain("not valid JSON");
    expect(message("folder")).toContain("not a regular file");

    for (const name of ["typo", "broken"]) expect(message(name)).not.toContain("s3cret");
  });
});

describe("Rex tab status", () => {
  test("reports only inside Rex or Herdr, and only to a terminal", () => {
    const written: string[] = [];

    const write = (text: string): void => {
      written.push(text);
    };

    expect(programStatus({}, true, write)).toBeNull();
    expect(programStatus({ REX_SESSION: "s1" }, false, write)).toBeNull();
    expect(
      programStatus({ REX_SESSION: "s1", BEACHBAR_PROGRAM_STATUS: "off" }, true, write),
    ).toBeNull();

    const report = programStatus({ REX_SESSION: "s1" }, true, write);

    report?.("blocked", "fix-auth: 2 pings");
    report?.("blocked", "fix-auth: 2 pings");

    expect(written).toEqual([
      `\x1b]7501;state=blocked:id=beachbar:app=beachbar:msg=${Buffer.from("fix-auth: 2 pings").toString("base64")}\x1b\\`,
    ]);
  });

  test("sets the Rex title and clears the startup record once the board loads", () => {
    const written: string[] = [];
    const report = programStatus({ REX_SESSION: "s1" }, true, (text) => written.push(text));

    report?.("working", "connecting", undefined, "Beachbar Watch");
    report?.("blocked", "fix-auth: 2 pings", "b_one", "Beachbar · fix-auth");
    report?.("idle", "fix-auth: 1 open task", "b_one", "Beachbar · fix-auth");

    expect(written).toEqual([
      "\x1b]2;Beachbar Watch\x1b\\",
      sequence("working", "connecting", "beachbar", "Beachbar Watch"),
      "\x1b]7501;state=clear:id=beachbar\x1b\\",
      "\x1b]2;Beachbar · fix-auth\x1b\\",
      sequence("blocked", "fix-auth: 2 pings", "beachbar-b_one", "Beachbar · fix-auth"),
      sequence("idle", "fix-auth: 1 open task", "beachbar-b_one", "Beachbar · fix-auth"),
    ]);
  });

  test("messages are one line of base64", () => {
    const report = sequence("idle", "a\nb", null);

    expect(report).toBe(
      `\x1b]7501;state=idle:app=beachbar:msg=${Buffer.from("a b").toString("base64")}\x1b\\`,
    );
  });

  test("status titles drop control characters and fit the 192-byte limit", () => {
    const report = sequence("idle", "", "beachbar", `a\nb${"🍹".repeat(80)}`);
    const encoded = /:title=([^:]*):/.exec(report)?.[1] ?? "";
    const title = Buffer.from(encoded, "base64");

    expect(title.length).toBeLessThanOrEqual(192);
    expect(title.toString("utf8")).toBe(`a b${"🍹".repeat(47)}`);
  });
});

describe("stacked watch", () => {
  test("uses theme roles for sections and status with neutral row titles", async () => {
    const { controller } = await loaded(new FakeSource(), false);
    const spans = controller.frame(90, 40).lines.flatMap((row) => row.spans);

    expect(spans).toContainEqual({ text: "Pings", role: "ping" });
    expect(spans).toContainEqual({ text: "Tasks", role: "accent" });
    expect(spans).toContainEqual({ text: "Activity", role: "info" });
    expect(spans).toContainEqual({ text: "Open", role: "positive" });
    expect(spans).toContainEqual({ text: "Write the docs for the limiter", role: "heading" });
  });

  test("opens sections and returns to the selected waiting ping after reading its thread", async () => {
    const source = new FakeSource();

    source.pending = [
      mention,
      {
        ...mention,
        seq: 10,
        ts: mention.ts - 1,
        message: message(8, "worker-1", "Already visible. Here is the additional context."),
      },
    ];

    const { controller } = await loaded(source, false);
    const frame = () => frameText(controller.frame(60, 20));

    expect(frame()).toContain("1 more ping");
    expect(frame()).toContain("Add a rate limiter");
    expect(await controller.key("space")).toBe("none");
    await controller.key("down");

    await controller.key("return");
    expect(controller.state.section).toBe("pings");
    expect(frame()).not.toContain("Tasks");
    const selection = controller.frame(60, 20).selection;

    await controller.key("return");
    await controller.opened();
    expect(frame()).toContain("worker-1 ·");
    expect(frame()).toContain("should the limiter be per route?");
    await controller.key("escape");
    expect(controller.state.section).toBe("pings");
    expect(controller.frame(60, 20).selection).toEqual(selection);
    expect(pingCount(controller.state, NOW)).toBe(2);
    await controller.key("escape");
    expect(controller.state.section).toBeNull();
  });

  test("opens an agent's visible messages and keeps the selection when leaving a thread", async () => {
    const source = new FakeSource();
    const reads: Array<[string, number | null]> = [];

    source.agentsValue.push({
      name: "worker-2",
      role: "worker",
      presence: "away",
      lastSeen: NOW - 180 * MINUTE,
      status: null,
      holding: [],
    });
    source.agentMessages = async (author, before) => {
      reads.push([author, before]);

      return [{ ...message(42, "worker-2", "A short DM."), channel: "dm:owner:worker-2" }];
    };

    const { controller } = await loaded(source, false);
    const frame = () => frameText(controller.frame(65, 20));

    await controller.key("a");
    expect(frame()).toContain("Last seen 3h ago");
    await controller.key("down");
    await controller.key("return");
    expect(reads).toEqual([["worker-2", null]]);
    expect(frame()).toContain("dm owner + worker-2");
    expect(frame()).toContain("A short DM.");
    await controller.key("return");
    await controller.opened();
    expect(source.opened).toEqual([42]);
    await controller.key("escape");
    expect(controller.state.selected).toBe("agent-message:42");
    await controller.key("escape");
    expect(controller.state.selected).toBe("agent:worker-2");
  });

  test("loads older agent messages once and shows progress", async () => {
    const source = new FakeSource();
    const reads: Array<number | null> = [];
    let deliver!: (messages: Message[]) => void;

    const older = new Promise<Message[]>((resolve) => {
      deliver = resolve;
    });

    source.agentMessages = async (_author, before) => {
      reads.push(before);

      return before === null
        ? Array.from({ length: 51 }, (_, index) => message(60 - index, "worker-1", "Recent"))
        : older;
    };

    const { controller } = await loaded(source, false);

    await controller.key("a");
    await controller.key("return");

    for (let page = 0; page < 10; page += 1) await controller.key("pagedown");

    expect(frameText(controller.frame(60, 20))).toContain("Older messages…");

    const request = controller.key("return");

    await controller.key("return");
    expect(frameText(controller.frame(60, 20))).toContain("Loading older messages…");
    expect(reads).toEqual([null, 11]);

    deliver([message(10, "worker-1", "Older")]);
    await request;
    expect(controller.state.agent?.messages).toHaveLength(51);
    expect(controller.state.selected).toBe("agent-message:10");
    expect(frameText(controller.frame(60, 20))).not.toContain("Older messages…");
  });

  test("browses private channels using the board's scoped thread read", async () => {
    const source = new FakeSource();
    const reads: string[] = [];
    const threads = await source.threads();

    source.channels = async () => [
      { name: "general", visibility: "open", createdBy: "owner", members: [] },
      {
        name: "dm-owner-worker",
        visibility: "private",
        createdBy: "owner",
        members: ["owner", "worker"],
      },
    ];

    const { controller } = await loaded(source, false);
    const frame = () => frameText(controller.frame(60, 20));

    source.threads = async function (channel?: string | null) {
      reads.push(channel ?? "");

      return threads;
    };

    await controller.key("c");
    expect(frame()).toContain("Private · owner, worker");
    await controller.key("down");
    await controller.key("return");
    expect(reads).toEqual(["dm-owner-worker"]);
    expect(frame()).toContain("Add a rate limiter");
    await controller.key("return");
    await controller.opened();
    await controller.key("escape");
    expect(controller.state.channel?.name).toBe("dm-owner-worker");
    await controller.key("escape");
    expect(controller.state.selected).toBe("channel:dm-owner-worker");
  });
});

describe("on OpenTUI", () => {
  test("draws the frame and reacts to keys in a real renderer", async () => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    const { mount } = await import("../src/watch/app");
    const setup = await createTestRenderer({ width: 40, height: 16 });
    const source = new FakeSource();
    const writes: string[] = [];
    const replies: Array<{ body: string; replyTo: number | null }> = [];
    source.pending = [{ ...mention, reason: "thread" }];

    const taken = task(4, "taken", "Add a rate limiter", "lead");
    let managed = task(4, "open", taken.brief);

    source.tasks = async (state) => (managed.state === state ? [managed] : []);
    source.thread = async (id) => ({
      root: message(id, "owner", taken.brief),
      task: managed,
      replies: [],
    });

    const controller = new WatchController(source, {
      now: () => NOW,
      writer: {
        addTask: async (_channel, body) => {
          writes.push(body);

          return { message: message(11, "lead", body), task: null, warnings: [] };
        },
        done: async (_id, note) => {
          writes.push(note);

          return (managed = { ...taken, state: "done" });
        },
        reopen: async () => (managed = { ...taken, state: "open", holder: null }),
        release: async () => (managed = { ...taken, state: "open", holder: null }),
        post: async ({ body, replyTo }) => {
          replies.push({ body, replyTo });

          return { message: message(12, "lead", body, replyTo), task: null, warnings: [] };
        },
      },
    });

    await controller.load();
    controller.connection("live");
    const reports: string[] = [];
    let quit = false;

    mount(
      tui,
      setup.renderer,
      controller,
      loadTheme("tide", {}),
      (state, text) => reports.push(`${state} ${text}`),
      () => {
        quit = true;
      },
    );

    await setup.renderOnce();

    const board = setup.captureCharFrame();

    // OpenTUI measures ↩ as one cell. The selected row should still reach the last column.
    const selected = setup
      .captureSpans()
      .lines.find((row) => row.spans.some((part) => part.text.includes("↩")));

    expect(selected?.spans.map((part) => part.bg.toInts().slice(0, 3))).toEqual(
      selected?.spans.map(() => [43, 66, 86]),
    );
    expect(selected?.spans.reduce((width, part) => width + part.width, 0)).toBe(40);

    expect(board).toContain("fix-auth · lead");
    expect(board).toContain("Pings  1 waiting");
    expect(reports.at(-1)).toBe("blocked fix-auth: 1 ping");

    // A lone Esc reaches the app only after the parser's escape-sequence timeout.
    const until = async (predicate: (frame: string) => boolean): Promise<string> => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await setup.renderOnce();

        const frame = setup.captureCharFrame();

        if (predicate(frame)) return frame;

        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      throw new Error(`frame never matched:\n${setup.captureCharFrame()}`);
    };

    setup.mockInput.pressKey("?");
    await until((frame) => frame.includes("Watch help") && frame.includes("↑↓ / j k  Move"));

    setup.mockInput.pressEscape();
    await until((frame) => frame.includes("Pings  1 waiting"));

    setup.mockInput.pressKey("r");
    await until((frame) => frame.includes("Reply to #4"));
    expect(await controller.submit("界".repeat(6_000))).toBe("redraw");
    expect(frameText(controller.frame(80, 16))).toContain("1616 UTF-8 bytes over");
    expect(controller.navigate(5)).toBe("redraw");
    expect(await controller.submit("This was meant for #4")).toBe("none");
    expect(replies).toEqual([]);
    await controller.opened();

    expect(controller.navigate(null)).toBe("redraw");
    setup.mockInput.pressKey("r");
    await until((frame) => frame.includes("Reply to #4"));
    await setup.mockInput.typeText("Use per-route limits");
    setup.mockInput.pressEnter();
    await until((frame) => frame.includes("Replied to #4"));
    expect(replies).toEqual([{ body: "Use per-route limits", replyTo: 4 }]);

    setup.mockInput.pressEnter();
    await until((frame) => frame.includes("esc back"));

    setup.mockInput.pressEscape();
    await until((frame) => frame.includes("x Dismiss") && frame.includes("Pings  1 waiting"));

    expect(reports.at(-1)).toBe("blocked fix-auth: 1 ping");

    setup.mockInput.pressKey("x");
    await until((frame) => frame.includes("Pings  0 waiting"));
    expect(reports.at(-1)).toBe("idle fix-auth: 1 open task");

    setup.mockInput.pressKey("n");
    await until((frame) => frame.includes("New task in #general"));
    await setup.mockInput.typeText("Run QA queue");
    setup.mockInput.pressEnter();
    await until((frame) => frame.includes("Task #11 added"));

    expect(writes).toEqual(["Run QA queue"]);
    expect(quit).toBe(false);

    expect(await controller.key("m")).toBe("none");
    expect(await controller.key("R")).toBe("redraw");
    expect(frameText(controller.frame(40, 16))).toContain("Reply to #4");
    await controller.key("escape");

    managed = taken;
    await controller.key("f5");
    setup.mockInput.pressKey("m");

    const menu = await until((frame) => frame.includes("Mark done"));

    expect(menu).toContain("Release task");
    expect(menu).not.toMatch(/Take task|Completed tasks|New task|Reply/);
    await controller.key("return");

    expect(await controller.submit("   ")).toBe("redraw");
    expect(frameText(controller.frame(40, 16))).toContain("Enter some text");
    expect(await controller.submit("Verified the fix")).toBe("redraw");
    expect(writes).toEqual(["Run QA queue", "Verified the fix"]);
    expect(managed.state).toBe("done");

    controller.openThread(4);
    await controller.opened();
    await controller.key("m");
    expect(frameText(controller.frame(40, 16))).toContain("Reopen task");
    await controller.key("return");

    expect(managed.state).toBe("open");

    setup.mockInput.pressKey("q");
    await until(() => quit);
    await setup.dispose();
  });
});
