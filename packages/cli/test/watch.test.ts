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

import { type WatchSource, WatchController } from "../src/watch/controller";
import { programStatus, sequence } from "../src/watch/program-status";
import { loadTheme } from "../src/watch/theme";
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
    return this.statusValue;
  }

  async tasks(state: string): Promise<Task[]> {
    return state === "open"
      ? [task(5, "open", "Write the docs for the limiter")]
      : [task(4, "taken", "Add a rate limiter to apps/api/checkout", "worker-1")];
  }

  async agents(): Promise<Agent[]> {
    return this.agentsValue;
  }

  async channels() {
    return [{ name: "general", visibility: "open" as const, createdBy: "owner", members: [] }];
  }

  async threads(): Promise<ThreadSummary[]> {
    return [
      {
        root: message(4, "owner", "Add a rate limiter"),
        task: null,
        replies: 1,
        lastAt: NOW - 4 * MINUTE,
      },
    ];
  }

  async inbox(peek: boolean) {
    this.peeks.push(peek);

    return { events: this.pending, cursor: 10, more: false };
  }

  async thread(id: number): Promise<Thread> {
    this.opened.push(id);

    return {
      root: message(id, "owner", "Add a rate limiter to apps/api/checkout. Done when tests pass."),
      task: task(id, "taken", "Add a rate limiter", "worker-1"),
      replies: [message(7, "worker-1", "@lead should the limiter be per route?", id)],
    };
  }
}

async function loaded(source = new FakeSource()) {
  const controller = new WatchController(source, () => NOW);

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
    expect(lines.every((entry) => Array.from(entry).length <= 40)).toBe(true);
    expect(lines[0]).toStartWith("fix-auth · lead");
    expect(lines[0]).toEndWith("● live");
    expect(text).toContain("Pings 1");
    expect(text).toContain("@ worker-1 2m @lead should the limiter");
    expect(text).toContain("Tasks 1 open · 1 taken");
    expect(text).toContain("#4 worker-1 Add a rate limiter");
    expect(text).toContain("Activity");
    expect(lines[15]).toStartWith("↑↓ move · ⏎ open");
  });

  test("never advances the viewer's inbox", async () => {
    const { source } = await loaded();

    expect(source.peeks).toEqual([true]);
  });

  test("Enter opens a ping's thread full-pane and clears the ping; Esc goes back", async () => {
    const { controller, source } = await loaded();

    expect(await controller.key("return")).toBe("redraw");
    expect(source.opened).toEqual([4]);

    const thread = frameText(controller.frame(40, 20));

    expect(thread).toContain("#4 #general · task taken by worker-1");
    expect(thread).toContain("esc back");

    await controller.key("escape");

    const board = frameText(controller.frame(40, 20));

    expect(board).not.toContain("Pings");
    expect(controller.tabStatus()).toEqual({ state: "idle", message: "fix-auth: 1 open task" });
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

    expect(text).toContain("! worker-1 40m task #4 has had no");
    expect(controller.tabStatus()).toEqual({ state: "blocked", message: "fix-auth: 1 ping" });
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
