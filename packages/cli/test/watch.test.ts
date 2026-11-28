import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  Agent,
  BoardEvent,
  Channel,
  Message,
  Status,
  Task,
  Thread,
  ThreadSummary,
} from "@beachside-internal/beachbar-protocol";

import stringWidth from "string-width";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import { cells, safeText } from "../src/watch/cells";
import { type WatchSource, type WatchWriter, WatchController } from "../src/watch/controller";
import { ownerActions } from "../src/watch/management";
import { watchOnce } from "../src/watch/run";
import { programStatus, sequence } from "../src/watch/program-status";
import { BUILT_IN_THEMES, loadTheme } from "../src/watch/theme";
import { agentProfile, agentRows, pingCount, rows, taskRows } from "../src/watch/model";
import { frameText, wrap } from "../src/watch/ui/presentation";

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

  searchCalls: string[] = [];

  async search(words: string): Promise<Message[]> {
    this.searchCalls.push(words);

    return [];
  }

  async agentMessages(_author: string, _before: number | null, _limit: number): Promise<Message[]> {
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

function fakeWriter(overrides: Partial<WatchWriter>): WatchWriter {
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected Watch write");
  };

  return {
    addTask: unexpected,
    assign: unexpected,
    createChannel: unexpected,
    deleteMessage: unexpected,
    dm: unexpected,
    done: unexpected,
    post: unexpected,
    release: unexpected,
    reopen: unexpected,
    take: unexpected,
    ...overrides,
  };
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
    const { controller } = await loaded(new FakeSource(), false);
    await controller.key("p");
    await controller.key("?");
    expect(frameText(controller.frame(40, 12))).toContain("Watch help");
    await controller.key("pagedown");
    await controller.key("pagedown");
    await controller.key("pagedown");
    await controller.key("pagedown");
    const legend = frameText(controller.frame(40, 16));
    expect(legend).toMatch(/@ +Mention/);
    expect(legend).toMatch(/» +Direct message/);
    expect(legend).toMatch(/↩ +Thread reply/);
    expect(await controller.key("x")).toBe("none");
    await controller.key("escape");
    expect(controller.state.screen).toBe("pings");
    expect(controller.state.cleared.size).toBe(0);
  });

  test("never advances the viewer's inbox", async () => {
    const { source } = await loaded();

    expect(source.peeks).toEqual([true]);
  });

  test("Enter opens a ping and Escape restores Pings without dismissing it", async () => {
    const { controller, source } = await loaded(new FakeSource(), false);
    let arrive: () => void = () => {};

    source.threadDelay = new Promise((resolve) => {
      arrive = resolve;
    });

    await controller.key("p");
    await controller.key("return");
    expect(frameText(controller.frame(46, 26))).toContain("Loading thread…");
    arrive();
    await controller.opened();
    expect(source.opened).toEqual([4]);
    expect(frameText(controller.frame(46, 26))).toContain("should the limiter be per route?");
    await controller.key("escape");

    expect(controller.state.screen).toBe("pings");
    expect(pingCount(controller.state, NOW)).toBe(1);
    expect(controller.tabStatus()).toMatchObject({ state: "blocked", message: "fix-auth: 1 ping" });
  });

  test("local navigation can open a thread by ID and return to the board", async () => {
    const { controller, source } = await loaded(new FakeSource(), false);

    expect(controller.navigate(4)).toBe("redraw");
    await controller.opened();
    expect(source.opened).toEqual([4]);
    expect(controller.state.thread?.root.id).toBe(4);
    expect(controller.navigate(null)).toBe("redraw");
    expect(controller.state.screen).toBe("channel");
    expect(pingCount(controller.state, NOW)).toBe(1);
  });

  test("the cursor moves over tasks and activity, and q quits", async () => {
    const { controller, source } = await loaded();

    await controller.key("down");
    await controller.key("return");

    expect(source.opened).toEqual([4]);
    expect(await controller.key("q")).toBe("quit");
  });

  test("agents and channels are views of their own", async () => {
    const { controller } = await loaded(new FakeSource(), false);

    await controller.key("a");
    expect(frameText(controller.frame(46, 26))).toMatch(/● worker-1 +#4/);
    await controller.key("c");
    expect(frameText(controller.frame(46, 26))).toContain("# general");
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

    const { controller } = await loaded(source, false);

    controller.openThread(4);
    await controller.opened();

    const text = frameText(controller.frame(46, 26));

    clean(text);
    expect(text).toMatch(/line one\n[^\n]*line two/);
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
  test("lands on the first pending thread by activity, then restores the chosen position", async () => {
    const threads = Array.from({ length: 22 }, (_, index) => ({
      root: message(index + 1, "worker-1", `Thread ${index + 1} body`),
      task: null,
      replies: 0,
      lastAt: index === 1 ? NOW : NOW - (22 - index) * MINUTE,
    }));

    class PendingSource extends FakeSource {
      override async threads(): Promise<ThreadSummary[]> {
        return [...threads].reverse();
      }
    }

    const source = new PendingSource();
    source.pending = [18, 12].map((id) => ({
      ...mention,
      seq: id,
      message: message(id + 100, "worker-1", "@lead review", id),
    }));

    const { controller } = await loaded(source, false);
    const frame = controller.frame(80, 36);
    const rows = frameText(frame).split("\n");
    const newRule = rows.findIndex((row) => row.endsWith(" New"));

    expect(controller.state.channel?.selected).toBe(12);
    expect(newRule).toBeGreaterThan(1);
    expect(newRule).toBeLessThan(15);
    expect(rows).toContain("▌Thread 12 body");
    expect(await controller.key("space")).toBe("redraw");
    expect(controller.state.channel?.selected).toBe(18);
    controller.frame(80, 36);
    const savedScroll = controller.state.channel?.scroll;

    await controller.key("space");
    expect(controller.state.screen).toBe("pings");
    await controller.key("escape");
    controller.frame(80, 36);
    expect(controller.state.channel?.selected).toBe(18);
    expect(controller.state.channel?.scroll).toBe(savedScroll);

    source.pending = [];
    const unpinged = await loaded(source, false);
    const bottom = frameText(unpinged.controller.frame(80, 36));

    expect(unpinged.controller.state.channel?.selected).toBeNull();
    expect(bottom).toContain("▌Thread 2 body");
  });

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

  test("the cursor stays on its ping when a new ping arrives above it", async () => {
    const source = new FakeSource();
    const earlier = { ...mention, seq: 8, ts: mention.ts - MINUTE };
    source.pending = [mention, earlier];
    const { controller } = await loaded(source, false);

    await controller.key("p");
    await controller.key("down");
    expect(controller.state.selected).toBe("ping:e8");
    source.pending = [posted(12, "a new ping"), mention, earlier];
    await controller.load();

    expect(controller.state.selected).toBe("ping:e8");
    await controller.key("x");
    expect(controller.state.cleared).toContain("ping:e8");
  });

  test("a vanished ping falls back to a remaining neighbour", async () => {
    const source = new FakeSource();
    const earlier = { ...mention, seq: 8, ts: mention.ts - MINUTE };
    source.pending = [mention, earlier];
    const { controller } = await loaded(source, false);

    await controller.key("p");
    await controller.key("down");
    expect(controller.state.selected).toBe("ping:e8");
    source.pending = [mention];
    await controller.load();
    await controller.key("x");

    expect(controller.state.cleared).toContain("ping:e9");
  });

  test("x is required to dismiss a ping even when there is no thread", async () => {
    const source = new FakeSource();
    source.statusValue.me.role = "owner";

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
    const { controller } = await loaded(source, false);
    source.failAgents = true;
    await controller.load();

    const text = frameText(controller.frame(46, 26));
    expect(controller.state.snapshot?.agents).toHaveLength(1);
    expect(text).toContain("Add a rate limiter");
    expect(text.split("\n").at(-1)).toContain("agents read failed");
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
      "beachbar",
      "ocean",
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

describe("Watch owner actions", () => {
  test("shows the owner actions for each task state", () => {
    const viewer = status();
    viewer.me = { ...viewer.me, name: "syn", role: "owner" };

    expect(ownerActions(task(1, "open", "Open"), viewer)).toEqual(["reply", "take", "assign"]);
    expect(ownerActions(task(2, "taken", "Mine", "syn"), viewer)).toEqual([
      "reply",
      "done",
      "release",
    ]);
    const held = task(3, "taken", "Held", "worker-1");

    expect(ownerActions(held, viewer)).toEqual(["reply", "reopen", "assign"]);
    expect(ownerActions({ ...held, stale: true }, viewer)).toEqual([
      "reply",
      "reopen",
      "assign",
      "take",
    ]);
    expect(ownerActions(task(4, "done", "Done"), viewer)).toEqual(["reply", "reopen"]);
  });

  test.each(["worker", "lead", "archived"] as const)(
    "shows read-only mode for %s",
    async (mode) => {
      const source = new FakeSource();
      source.statusValue.me.role = mode === "archived" ? "owner" : mode;
      source.statusValue.board.archived = mode === "archived";

      const { controller } = await loaded(source, false);
      const frame = controller.frame(100, 30);

      expect(frame.input).toBeUndefined();
      expect(frameText(frame)).toContain(`read-only (${mode})`);
      expect(frameText(frame)).not.toContain("Message #general");
      expect(ownerActions(task(1, "open", "Open"), source.statusValue)).toEqual([]);
    },
  );
});

describe("interactive Watch layout and navigation", () => {
  test("loads completed tasks only when needed and filters Active, Done and All", async () => {
    const source = new FakeSource();
    const read: string[] = [];
    source.tasks = async (state) => {
      read.push(state);

      const tasks = [
        task(1, "open", "Open task"),
        task(2, "taken", "Taken task", "worker-1"),
        { ...task(3, "done", "Completed task"), settledAt: NOW },
      ];

      return tasks.filter((entry) => entry.state === state);
    };

    const { controller } = await loaded(source, false);

    const taskIds = () => {
      const snapshot = controller.state.snapshot;

      if (snapshot === null) throw new Error("Watch did not load");

      return taskRows(snapshot, NOW, controller.state.taskFilter).map(({ id }) => id);
    };

    const completedReads = () => read.filter((state) => state === "done").length;

    expect(read).toEqual(["open", "taken"]);
    expect(controller.state.doneStatus).toBe("idle");
    await controller.events([posted(20, "An earlier task ends", { type: "task.done" })]);
    expect(completedReads()).toBe(0);
    await controller.key("T");
    expect(controller.state.taskFilter).toBe("active");
    expect(taskIds()).toEqual([1, 2]);
    expect(controller.state.doneStatus).toBe("ready");
    expect(completedReads()).toBe(1);

    await controller.key("f");
    expect(controller.state.taskFilter).toBe("done");
    expect(controller.state.selected).toBe("task:3");
    expect(taskIds()).toEqual([3]);
    await controller.key("right");
    expect(controller.state.taskFilter).toBe("all");
    expect(taskIds()).toEqual([1, 2, 3]);
    await controller.dispatch({ kind: "shortcut", key: "2", pane: "feed" });
    expect(controller.state.taskFilter).toBe("done");
    expect(completedReads()).toBe(1);
    await controller.key("return");
    await controller.opened();
    expect(source.opened).toEqual([3]);
    await controller.key("escape");
    expect(controller.state.taskFilter).toBe("done");
    expect(controller.state.selected).toBe("task:3");

    await controller.events([posted(21, "A regular message")]);
    expect(completedReads()).toBe(1);
    await controller.events([posted(22, "Another completed task", { type: "task.done" })]);
    expect(completedReads()).toBe(2);
  });

  test("reconciles task state changes across parallel reads and stale read fallbacks", async () => {
    const source = new FakeSource();
    const open = task(1, "open", "Recently taken");
    const taken = task(2, "taken", "Recently completed", "worker-1");
    const recentlyTaken = { ...open, state: "taken", holder: "worker-2", takenAt: NOW } as const;
    const completed = { ...taken, state: "done", settledAt: NOW } as const;
    const reopened = { ...taken, state: "open", holder: null, takenAt: null } as const;
    let stage = "initial";

    source.tasks = async (state) => {
      if (stage === "initial") {
        if (state === "open") return [open];

        if (state === "taken") return [taken];

        return [];
      }

      if (stage === "settle") {
        if (state === "open")
          throw new BoardError("UNAVAILABLE", "flaky", "Open tasks unavailable");

        if (state === "taken") return [recentlyTaken, taken];

        return [completed];
      }

      if (state === "done") throw new BoardError("UNAVAILABLE", "flaky", "Done tasks unavailable");

      return state === "open" ? [reopened] : [recentlyTaken];
    };

    const { controller } = await loaded(source, false);
    await controller.key("T");
    const tasks = () => controller.state.snapshot?.tasks.map(({ id, state }) => [id, state]).sort();
    stage = "settle";
    await controller.events([posted(20, "Task done", { type: "task.done", task: completed })]);
    expect(tasks()).toEqual([
      [1, "taken"],
      [2, "done"],
    ]);
    stage = "reopen";
    await controller.events([
      posted(21, "Task reopened", { type: "task.reopened", task: reopened }),
    ]);
    expect(tasks()).toEqual([
      [1, "taken"],
      [2, "open"],
    ]);
  });

  test("narrow Escape opens the sidebar at the top level and returns through it", async () => {
    const { controller } = await loaded(new FakeSource(), false);
    controller.resize(46);

    expect(await controller.key("backspace")).toBe("none");
    expect(await controller.key("escape")).toBe("redraw");
    expect(controller.state.screen).toBe("sidebar");
    expect(controller.state.sidebarPlace).toBe("channel:general");
    expect(await controller.key("escape")).toBe("redraw");
    expect(controller.state.screen).toBe("channel");
  });

  test("opens an agent's held task and starts or visits their direct channel", async () => {
    const source = new FakeSource();
    source.statusValue.me = { ...source.statusValue.me, name: "owner", role: "owner" };
    const writes: Array<[string, string]> = [];

    const channel = {
      name: "dm:owner:worker-1",
      visibility: "private",
      createdBy: "owner",
      members: ["owner", "worker-1"],
    } as const;

    const channels = await source.channels();
    source.channels = async () => channels;

    const writer = fakeWriter({
      dm: async (recipient, body) => {
        writes.push([recipient, body]);
        channels.push({ ...channel, members: [...channel.members] });

        return {
          message: { ...message(21, "owner", body), channel: channel.name },
          task: null,
          warnings: [],
        };
      },
    });

    const controller = new WatchController(source, { now: () => NOW, writer });
    await controller.load();
    await controller.key("a");
    await controller.key("return");
    expect(agentProfile(controller.state)?.lastSeen).toBe(NOW - MINUTE);
    expect(agentRows(controller.state)[0]?.key).toBe("agent-task:4");
    await controller.key("return");
    await controller.opened();
    expect(source.opened).toEqual([4]);
    await controller.key("escape");

    await controller.key("n");
    expect(controller.state.action).toMatchObject({
      kind: "input",
      form: { action: "dm", recipient: "worker-1" },
    });
    await controller.key("escape");
    await controller.key("d");
    expect(controller.state.action).toMatchObject({ kind: "input", form: { action: "dm" } });
    await controller.submit("Please check the handoff");
    expect(controller.state.channel?.name).toBe(channel.name);
    expect(writes).toEqual([["worker-1", "Please check the handoff"]]);
    await controller.key("escape");
    await controller.key("d");
    expect(controller.state.channel?.name).toBe(channel.name);
    expect(controller.state.action).toBeNull();
    expect(writes).toHaveLength(1);

    source.statusValue.me.role = "worker";
    await controller.load();
    await controller.key("escape");
    expect(await controller.key("n")).toBe("none");
    expect(writes).toHaveLength(1);
  });

  test("creates a channel from the channel list and cycles open and private channels", async () => {
    const source = new FakeSource();
    source.statusValue.me = { ...source.statusValue.me, name: "owner", role: "owner" };

    const channels: Channel[] = [
      ...(await source.channels()),
      { name: "website", visibility: "private", createdBy: "owner", members: ["owner"] },
    ];

    source.channels = async () => channels;
    const writes: Array<[string, boolean, string[]]> = [];

    const writer = fakeWriter({
      createChannel: async (name, isPrivate, members) => {
        writes.push([name, isPrivate, members]);
        const channel: Channel = { name, visibility: "open", createdBy: "owner", members };
        channels.push(channel);

        return channel;
      },
    });

    const controller = new WatchController(source, { now: () => NOW, writer });

    await controller.load();
    await controller.key("c");
    expect(controller.state.selected).toBe("channel:general");
    await controller.key("n");
    expect(controller.state.action).toMatchObject({
      kind: "input",
      form: { action: "createChannel" },
    });
    await controller.submit("Invalid channel");
    expect(controller.state.actionError).toMatch(/^Bad channel name/);
    expect(writes).toEqual([]);
    await controller.submit("#design");
    expect(writes).toEqual([["design", false, []]]);
    expect(controller.state.channel?.name).toBe("design");
    await controller.key("]");
    expect(controller.state.channel?.name).toBe("website");
    await controller.key("[");
    expect(controller.state.channel?.name).toBe("design");
    await controller.key("c");
    expect(controller.state.selected).toBe("channel:design");

    source.statusValue.me.role = "worker";
    await controller.load();
    expect(await controller.key("C")).toBe("none");
    expect(await controller.key("n")).toBe("none");
    expect(writes).toHaveLength(1);
  });

  test("fits every pane and overlay at both width breakpoints", async () => {
    const { controller } = await loaded(new FakeSource(), false);
    controller.openThread(4);
    await controller.opened();

    for (const width of [1, 8, 40, 46, 99, 100, 149, 150, 160, 200]) {
      for (const overlay of ["", "?", "/"]) {
        if (overlay !== "") await controller.key(overlay);
        const frame = controller.frame(width, 32);
        expect(frame.lines).toHaveLength(32);

        for (const line of frame.lines) {
          expect(stringWidth(line.spans.map((span) => span.text).join(""))).toBe(width);
        }

        if (overlay !== "") await controller.key("escape");
      }
    }

    const narrow = frameText(controller.frame(46, 30));
    const medium = frameText(controller.frame(100, 30));
    const wide = frameText(controller.frame(160, 30));
    expect(narrow).not.toContain("Jump to");
    expect(medium).toContain("Jump to");
    expect(medium).not.toContain("1 thread · 0 tasks");
    expect(wide).toContain("1 thread · 0 tasks");
    expect(wide).toMatch(/Thread.*#4/);
    expect(controller.state.thread?.root.id).toBe(4);
  });

  test("jump resolves prefixed results locally and only searches plain words", async () => {
    const source = new FakeSource();
    const { controller } = await loaded(source, false);
    controller.frame(100, 30);
    await controller.key("tab");
    const focus = controller.state.focus;

    await controller.key("/", false);

    for (const query of ["#4", "@worker", "#gen", "li"]) {
      controller.updateInput(query);
      expect(controller.state.jump?.query).toBe(query);
    }

    controller.updateInput("#4");
    expect(controller.state.jump?.results[0]?.label).toContain("#4");
    expect(source.searchCalls).toEqual([]);
    controller.updateInput("limiter");
    await Bun.sleep(300);
    expect(source.searchCalls).toEqual(["limiter"]);
    await controller.key("escape");

    expect(controller.state.jump).toBeNull();
    expect(controller.state.focus).toBe(focus);
    expect(source.peeks.every(Boolean)).toBe(true);
  });

  test("jump lists open and taken tasks before recently completed tasks", async () => {
    const source = new FakeSource();

    const tasks = [
      { ...task(7, "done", "Earlier task"), settledAt: NOW - 2 * MINUTE },
      task(6, "taken", "Taken task", "worker-1"),
      { ...task(3, "done", "Latest task"), settledAt: NOW - MINUTE },
      task(5, "open", "Open task"),
    ];

    source.tasks = async (state) => tasks.filter((entry) => entry.state === state);

    const { controller } = await loaded(source, false);
    await controller.key("/");
    controller.updateInput("task");
    await controller.load();

    const jump = controller.state.jump?.results.filter((entry) => entry.group === "Tasks");

    expect(jump?.map((entry) => entry.key)).toEqual(["task:5", "task:6", "task:3", "task:7"]);
    await controller.key("escape");
  });

  test("empty Jump lists the last five unique destinations before places needing attention", async () => {
    const source = new FakeSource();

    const tasks = [
      task(5, "open", "Ready to pick up"),
      task(6, "taken", "In progress", "worker-1"),
      task(7, "done", "Already finished"),
    ];

    source.tasks = async (state) => tasks.filter((entry) => entry.state === state);
    source.channels = async () =>
      ["general", "alpha", "beta", "gamma"].map((name) => ({
        name,
        visibility: "open",
        createdBy: "owner",
        members: [],
      }));
    source.agentsValue[0] = {
      name: "worker-1",
      role: "lead",
      presence: "online",
      holding: [6],
      lastSeen: NOW - MINUTE,
      status: null,
    };

    const { controller } = await loaded(source, false);
    controller.openThread(21);
    await controller.opened();
    controller.navigate(null, { channel: "alpha" });
    controller.navigate(null, { channel: "beta" });
    await controller.key("/");
    controller.updateInput("@worker-1");
    await controller.key("return");
    controller.navigate(null, { channel: "gamma" });
    controller.navigate(null, { channel: "alpha" });
    await controller.key("/");

    const results = controller.state.jump?.results;
    const recent = results?.filter(({ group }) => group === "Recent").map(({ key }) => key);
    const needs = results?.filter(({ group }) => group === "Needs you").map(({ key }) => key);

    expect(results?.[0]?.group).toBe("Recent");
    expect(recent).toEqual([
      "recent:channel:alpha",
      "recent:channel:gamma",
      "recent:agent:worker-1",
      "recent:channel:beta",
      "recent:thread:21",
    ]);
    expect(needs).toEqual(["task:5"]);
    expect(results?.some(({ key }) => key === "task:7")).toBe(false);

    const spans = controller.frame(160, 36).lines.flatMap((entry) => entry.spans);

    expect(spans).toContainEqual(expect.objectContaining({ text: "● ", role: "positive" }));
    expect(spans).toContainEqual(expect.objectContaining({ text: " LEAD ", role: "chip" }));
    expect(spans).toContainEqual(expect.objectContaining({ text: "holding ", role: "muted" }));
    expect(spans).toContainEqual(expect.objectContaining({ text: "#6", role: "accent" }));

    await controller.key("escape");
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
    expect(frame()).toContain("○ worker-2");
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

  test("loads ten recent messages for the selected agent and preserves the request scope", async () => {
    const source = new FakeSource();
    const reads: [string, number | null, number][] = [];
    let deliver!: (messages: Message[]) => void;

    const recent = new Promise<Message[]>((resolve) => {
      deliver = resolve;
    });

    source.agentMessages = async (author, before, limit) => {
      reads.push([author, before, limit]);

      return recent;
    };

    const { controller } = await loaded(source, false);
    controller.resize(60);

    await controller.key("a");
    await controller.key("return");
    expect(frameText(controller.frame(60, 20))).toContain("Loading messages…");
    await controller.key("f5");
    expect(reads).toEqual([["worker-1", null, 10]]);

    const finished = new Promise<void>((resolve) => {
      controller.onChange = () => {
        if (controller.state.agent?.loading === false) resolve();
      };
    });

    deliver(Array.from({ length: 12 }, (_, index) => message(49 + index, "worker-1", "Recent")));
    await finished;

    expect(controller.state.agent?.messages.map(({ id }) => id)).toEqual([
      60, 59, 58, 57, 56, 55, 54, 53, 52, 51,
    ]);
    expect(frameText(controller.frame(60, 20))).not.toContain("Older messages");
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
    expect(frame()).toContain("# dm-owner-worker private");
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
  test("preserves multiline drafts and input position through live resize", async () => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    const { mount } = await import("../src/watch/app");

    await using setup = await createTestRenderer({ width: 46, height: 28, kittyKeyboard: true });

    const source = new FakeSource();
    const replies: Array<{ body: string; replyTo: number | null }> = [];
    const root = message(4, "syn", "Verify the redesign");
    const open = task(4, "open", root.body);
    let rejectSend = true;
    let quit = false;

    source.statusValue.me = { ...source.statusValue.me, role: "owner", name: "syn" };
    source.thread = async () => ({ root, task: open, replies: [] });

    const controller = new WatchController(source, {
      now: () => NOW,
      writer: {
        createChannel: async (name) => ({
          name,
          visibility: "open",
          createdBy: "lead",
          members: [],
        }),
        addTask: async (_channel, body) => ({
          message: message(11, "syn", body),
          task: null,
          warnings: [],
        }),
        dm: async (_recipient, body) => ({
          message: message(13, "syn", body),
          task: null,
          warnings: [],
        }),
        take: async () => open,
        done: async () => open,
        reopen: async () => open,
        release: async () => open,
        assign: async () => open,
        deleteMessage: async () => root,
        post: async ({ body, replyTo }) => {
          if (rejectSend)
            throw new BoardError("UNAVAILABLE", "retry", "Write temporarily unavailable");

          replies.push({ body, replyTo });

          return { message: message(12, "syn", body, replyTo), task: null, warnings: [] };
        },
      },
    });

    await controller.load();
    controller.connection("live");
    controller.openThread(4);
    await controller.opened();

    const reports: string[] = [];

    mount(
      tui,
      setup.renderer,
      controller,
      loadTheme("ocean", {}),
      (state, text) => reports.push(`${state} ${text}`),
      () => {
        quit = true;
      },
    );

    const input = () => setup.renderer.root.findDescendantById("watch-thread-composer-editor");
    const jump = () => setup.renderer.root.findDescendantById("watch-jump");

    // A lone Esc can reach the app after the parser's escape-sequence timeout.
    const until = async (predicate: () => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await setup.renderOnce();

        if (predicate()) return;

        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      throw new Error(`frame never matched:\n${setup.captureCharFrame()}`);
    };

    setup.mockInput.pressKey("r");
    await until(() => input() instanceof tui.TextareaRenderable);

    const editor = input();

    if (!(editor instanceof tui.TextareaRenderable)) throw new Error("Composer was not mounted");

    expect(editor).not.toBeInstanceOf(tui.InputRenderable);
    expect(setup.captureCharFrame()).toContain("Reply as syn");

    const narrowLeft = editor.x;

    await setup.mockInput.typeText("first line");
    setup.mockInput.pressEnter({ shift: true });
    await setup.mockInput.typeText("second line");

    const draft = "first line\nsecond line";

    expect(editor.plainText).toBe(draft);
    expect(replies).toEqual([]);

    setup.resize(160, 30);
    await until(() => editor.x !== narrowLeft);
    expect(input()).toBe(editor);
    expect(editor.plainText).toBe(draft);

    const surface = setup
      .captureSpans()
      .lines[0]?.spans.map((part) => part.bg.toInts().slice(0, 3));

    expect(surface).toContainEqual([11, 16, 32]);
    expect(reports.some((report) => report.includes("fix-auth"))).toBe(true);

    setup.mockInput.pressEscape();
    await until(() => input() === undefined);
    setup.mockInput.pressKey("r");
    await until(() => input() instanceof tui.TextareaRenderable);

    const restored = input();

    if (!(restored instanceof tui.TextareaRenderable)) throw new Error("Composer was not restored");

    expect(restored.plainText).toBe(draft);

    setup.mockInput.pressEnter();
    await until(() => setup.captureCharFrame().includes("Write temporarily unavailable"));
    expect(restored.plainText).toBe(draft);
    expect(replies).toEqual([]);

    rejectSend = false;
    setup.mockInput.pressEnter();
    await until(() => input() === undefined && replies.length === 1);
    expect(replies).toEqual([{ body: draft, replyTo: 4 }]);

    setup.mockInput.pressKey("k", { ctrl: true });
    await until(() => jump() instanceof tui.InputRenderable);
    await setup.mockInput.typeText("#gen");
    await until(() =>
      setup
        .captureSpans()
        .lines.some((row) =>
          row.spans.some(
            (part) =>
              part.text.includes("gen") && (part.attributes & tui.TextAttributes.UNDERLINE) !== 0,
          ),
        ),
    );
    setup.mockInput.pressEscape();
    await until(() => jump() === undefined);

    setup.mockInput.pressKey("t", { shift: true });
    await until(() => controller.state.screen === "tasks");

    setup.mockInput.pressKey("q");
    await until(() => quit);
  });
});
