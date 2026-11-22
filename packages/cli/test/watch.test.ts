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
import { loadTheme } from "../src/watch/theme";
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

  async channels() {
    return [{ name: "general", visibility: "open" as const, createdBy: "owner", members: [] }];
  }

  async threads(): Promise<ThreadSummary[]> {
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

async function loaded(source = new FakeSource()) {
  const controller = new WatchController(source, { now: () => NOW, debounceMs: 0 });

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
    expect(lines[15]).toBe("↑↓ ⏎ open · x dismiss · r a c · q quit");
  });

  test("never advances the viewer's inbox", async () => {
    const { source } = await loaded();

    expect(source.peeks).toEqual([true]);
  });

  test("Enter opens a ping's thread full-pane and clears the ping; Esc goes back", async () => {
    const { controller, source } = await loaded();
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

    const board = frameText(controller.frame(40, 20));

    expect(board).not.toContain("Pings");
    expect(controller.tabStatus()).toMatchObject({
      state: "idle",
      message: "fix-auth: 1 open task",
    });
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

  test("x dismisses a ping, and Enter dismisses one with nothing to open", async () => {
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
    expect(await controller.key("return")).toBe("redraw");
    expect(source.opened).toEqual([]);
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
    expect(lines.at(-1)).toBe("↑↓ ⏎ open · x dismiss · r a c · q quit");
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

  test("each board gets its own Rex record", () => {
    const written: string[] = [];
    const report = programStatus({ REX_SESSION: "s1" }, true, (text) => written.push(text));

    report?.("idle", "a", "b_one");
    report?.("idle", "a", "b_two");

    expect(written[0]).toContain(":id=beachbar-b_one:");
    expect(written[1]).toContain(":id=beachbar-b_two:");
  });

  test("messages are one line of base64", () => {
    const report = sequence("idle", "a\nb", null);

    expect(report).toBe(
      `\x1b]7501;state=idle:app=beachbar:msg=${Buffer.from("a b").toString("base64")}\x1b\\`,
    );
  });
});

describe("on OpenTUI", () => {
  test("draws the frame and reacts to keys in a real renderer", async () => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    const { mount } = await import("../src/watch/app");
    const setup = await createTestRenderer({ width: 40, height: 16 });
    const { controller } = await loaded();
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

    expect(board).toContain("fix-auth · lead");
    expect(board).toContain("Pings 1");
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

    setup.mockInput.pressEnter();
    await until((frame) => frame.includes("esc back"));

    setup.mockInput.pressEscape();
    await until((frame) => frame.includes("⏎ open") && !frame.includes("Pings"));

    expect(reports.at(-1)).toBe("idle fix-auth: 1 open task");

    setup.mockInput.pressKey("q");
    await until(() => quit);
    await setup.dispose();
  });
});
