import { describe, expect, test } from "bun:test";

import type { BoardEvent, GuardDetail, Message, Task } from "@beachside-internal/beachbar-protocol";

import {
  type PaneContent,
  feedContent,
  pingContent,
  taskContent,
  threadContent,
} from "../src/watch/content";
import { cells } from "../src/watch/cells";
import { type Line, fit } from "../src/watch/frame";
import { type Snapshot, addActivity, initialState } from "../src/watch/model";

const NOW = new Date(2026, 10, 27, 14, 32).getTime();

const MINUTE = 60_000;

function snapshot(): Snapshot {
  return {
    status: {
      board: {
        id: "b_test",
        name: "fix-auth",
        archived: false,
        settings: {
          staleMinutes: 15,
          workerTasks: false,
          guard: { mode: "enforce", checks: ["secret"], threshold: 0.7, onError: "allow" },
        },
      },
      me: { name: "syn", role: "owner", tokenExpiresAt: null, status: null },
      holding: [],
      assigned: [],
      pending: 0,
      openTasks: 0,
      cursor: 0,
    },
    tasks: [],
    tasksCapped: false,
    agents: [],
    channels: [],
    pending: [],
    more: false,
  };
}

function message(
  id: number,
  author: string,
  body: string,
  role: Message["role"] = "worker",
): Message {
  return {
    id,
    channel: "general",
    root: null,
    author,
    role,
    kind: "note",
    body,
    createdAt: NOW - MINUTE,
    deleted: false,
  };
}

function task(id: number, state: Task["state"], holder: string | null = null): Task {
  return {
    id,
    channel: "general",
    state,
    brief: "Update the docs",
    createdBy: "lead",
    assignee: null,
    holder,
    takenAt: holder === null ? null : NOW - 2 * MINUTE,
    settledAt: null,
    note: null,
    stale: false,
    replies: 0,
  };
}

function event(seq: number, type: BoardEvent["type"], reason: string): BoardEvent {
  return {
    seq,
    ts: NOW - seq * MINUTE,
    type,
    reason,
    actor: "worker-1",
    channel: "general",
    message: null,
    task: null,
    detail: null,
  };
}

function records(pane: PaneContent): Line[] {
  return [...pane.header, ...pane.lines, ...(pane.footer ?? [])];
}

function paneText(pane: PaneContent, width: number): string {
  return records(pane)
    .map((entry) => {
      const prefix = entry.bar === undefined ? "" : "▌";

      return (
        prefix +
        fit(entry, width - cells(prefix))
          .spans.map(({ text }) => text)
          .join("")
      );
    })
    .join("\n");
}

describe("Watch conversation panes", () => {
  test("the feed groups dates, locates New, and distinguishes authors, code, and mentions", () => {
    const board = snapshot();
    const state = initialState(false);

    const first = {
      ...message(1, "lead", "Yesterday", "lead"),
      createdAt: new Date(2026, 10, 26, 14, 12).getTime(),
    };

    const second = message(4, "syn", "Rate limit `api/checkout`.\nDone when: bun test", "owner");
    const third = message(7, "worker-1/reviewer", "@syn. Reviewed the refill logic.");
    const fourth = { ...message(8, "worker-2", "Follow-up"), createdAt: third.createdAt + 1 };
    const taken = task(4, "taken", "worker-1");

    board.pending = [{ ...event(1, "message.posted", "mention"), message: third }];
    state.snapshot = board;
    state.channel = {
      name: "general",
      selected: 8,
      scroll: 0,
      newCount: 0,
      error: null,
      threads: [
        { root: third, task: null, replies: 0, lastAt: NOW },
        { root: second, task: taken, replies: 2, lastAt: NOW - 2 * MINUTE },
        { root: first, task: null, replies: 0, lastAt: first.createdAt },
        { root: fourth, task: null, replies: 0, lastAt: NOW },
      ],
    };

    const pane = feedContent(state, NOW, 46, true);
    const text = paneText(pane, 46);
    const spans = records(pane).flatMap((row) => row.spans);

    expect(text).toContain("Yesterday");
    expect(text).toMatch(/─ Yesterday ─+\s*\n lead  2:12 PM/);
    expect(text).toContain("Today");
    expect(pane.header).toHaveLength(2);
    expect(
      pane.header[0]?.spans
        .map(({ text }) => text)
        .join("")
        .trim(),
    ).toBe("─".repeat(46));
    expect(text).toContain("state=taken");
    expect(text).toContain("holder=worker-1");
    expect(text).toContain("done when  bun test");
    expect(text).toContain("in 13m if quiet");
    expect(text).toContain("2 replies  Last reply 2m ago");
    expect(text).not.toContain("lead LEAD");
    expect(text.indexOf("New")).toBeGreaterThan(text.indexOf("2 replies"));
    expect(text.indexOf("New")).toBeLessThan(text.indexOf("reviewer via worker-1"));
    expect(spans).toContainEqual({ text: " OWNER ", role: "chip" });
    expect(spans).toContainEqual({ text: "api/checkout", role: "code" });
    expect(spans).toContainEqual({ text: "@syn", role: "mention" });
    expect(spans).toContainEqual({
      text: "2 replies",
      role: "heading",
      underline: true,
      action: { kind: "reply-link" },
    });

    for (const [width, narrow] of [
      [46, true],
      [120, false],
    ] as const) {
      const feed = feedContent(state, NOW, width, narrow);
      const pending = feed.anchors.get("thread:7") ?? -1;
      const selected = feed.anchors.get("thread:8") ?? -1;

      expect(feed.lines[pending]?.bar).toBe("ping");
      expect(feed.lines[pending]?.selected).toBe(false);
      expect(feed.lines[selected]?.bar).toBe("accent");
      expect(feed.lines[selected]?.selected).toBe(true);
      expect(feed.lines[selected + 1]?.bar).toBe("accent");
      expect(feed.lines[selected - 1]?.spans.map(({ text }) => text).join("")).toBe("");
      expect(feed.lines[pending - 1]?.spans[0]).toEqual({ text: " ", role: "text" });
      expect(feed.lines[pending - 1]?.spans.find(({ text }) => text.includes("New"))?.role).toBe(
        "ping",
      );
      expect(feed.starts).toContain(pending - 1);
      expect(feed.starts).toContain(selected);
    }

    state.focus = "sidebar";
    const wide = feedContent(state, NOW, 120, false);
    const wideSelection = wide.lines[wide.anchors.get("thread:8") ?? -1];

    expect(wide.header).toHaveLength(3);
    expect(paneText(wide, 120)).toContain("4 threads · 1 task");
    expect(wide.lines[0]?.spans.map(({ text }) => text).join("")).toContain("Yesterday");
    expect(wideSelection?.selected).toBe(false);
    expect(wideSelection?.bar).toBe("muted");
  });

  test("thread replies can be selected and archived boards omit write hints", () => {
    const state = initialState(false);
    const board = snapshot();
    const root = message(1, "lead", "Initial note");
    const reply = message(2, "worker-1/reviewer", "CJK 深い and emoji 👨‍👩‍👧‍👦");

    state.snapshot = board;
    state.thread = { root, task: null, replies: [reply] };
    state.threadIndex = 1;
    state.focus = "thread";

    for (const width of [1, 16, 46, 56, 130]) {
      const pane = threadContent(state, NOW, width, width < 100);
      const text = paneText(pane, width);

      const selected = pane.lines[pane.anchors.get("message:2") ?? -1];

      expect(selected?.selected).toBe(true);
      expect(selected?.bar).toBe("accent");
      expect(
        pane.lines.filter((entry) => entry.selected).every((entry) => entry.bar === "accent"),
      ).toBe(true);

      for (const row of text.split("\n")) {
        expect(cells(row)).toBeLessThanOrEqual(width);
      }
    }

    expect(paneText(threadContent(state, NOW, 56, false), 56)).toContain("\n as owner: d delete");
    board.status.board.archived = true;
    expect(paneText(threadContent(state, NOW, 56, false), 56)).not.toContain("d delete");
  });

  test("pane headers share one rule, one blank and a body inset at each breakpoint", () => {
    const state = initialState(false);
    state.snapshot = snapshot();
    state.doneStatus = "ready";
    state.channel = {
      name: "general",
      selected: null,
      scroll: 0,
      newCount: 0,
      error: null,
      threads: [],
    };
    state.thread = { root: message(42, "lead", "Thread body"), task: null, replies: [] };

    for (const [columns, width] of [
      [46, 46],
      [100, 69],
      [120, 89],
      [170, 56],
    ] as const) {
      const narrow = columns < 100;
      const side = columns >= 150;
      const feed = feedContent(state, NOW, width, narrow);
      const thread = threadContent(state, NOW, width, narrow, side);
      const pings = pingContent(state, NOW, width, narrow);
      const tasks = taskContent(state, NOW, width, narrow);

      for (const pane of [feed, thread, pings, tasks]) {
        const rule = pane === feed && narrow ? 0 : 1;

        expect(pane.header).toHaveLength(pane === tasks && narrow ? 5 : rule + 2);
        expect(pane.header[rule]?.spans).toEqual([{ text: "─".repeat(width), role: "rule" }]);
        expect(pane.header[rule + 1]?.spans.map(({ text }) => text).join("")).toBe("");
      }

      const [feedTitle, threadTitle, pingsTitle, tasksTitle] = [feed, thread, pings, tasks].map(
        (pane) =>
          pane.header[0]?.spans
            .map(({ text }) => text)
            .join("")
            .trim() ?? "",
      );

      expect(feedTitle?.includes("#general")).toBe(!narrow);

      if (!narrow) expect(feedTitle).toEndWith("0 threads · 0 tasks");
      expect(threadTitle).toStartWith(narrow ? "Thread · #general" : "Thread #general · #42");
      expect(threadTitle).toEndWith(side ? "×" : "esc");
      expect(pingsTitle?.startsWith("Pings")).toBe(!narrow);
      expect(pingsTitle).toEndWith("0 waiting");
      expect(tasksTitle?.startsWith("Tasks")).toBe(!narrow);
      expect(
        tasks.header[narrow ? 3 : 0]?.spans
          .filter((part) => part.action !== undefined)
          .map(({ text }) => text),
      ).toEqual(
        narrow ? ["active 0", "done 0", "all 0", "f filter"] : ["active 0", "done 0", "all 0"],
      );
      expect(thread.lines[0]?.selected).toBe(false);
      expect(thread.lines[0]?.bar).toBeUndefined();
    }
  });

  test("the feed shows live channel activity in timestamp order without guard scores", () => {
    const state = initialState(false);
    const root = message(2, "worker-1", "Initial note");
    const held = task(2, "taken", "worker-1");
    const took = { ...event(2, "task.taken", "all"), ts: root.createdAt + 1, task: held };

    const refused = {
      ...event(3, "task.take_refused", "all"),
      ts: root.createdAt + 2,
      actor: "syn",
      task: { ...held, holder: "current-holder" },
      detail: "worker-1",
    };

    const flagged = { ...event(4, "guard.flagged", "guard"), ts: root.createdAt + 3 };

    const detail: GuardDetail = {
      op: "post",
      mode: "report",
      findings: [{ check: "secret", score: 0.95, source: "test" }],
      model: null,
      error: null,
    };

    state.snapshot = snapshot();
    state.channel = {
      name: "general",
      selected: null,
      scroll: 0,
      newCount: 0,
      error: null,
      threads: [{ root, task: null, replies: 0, lastAt: root.createdAt }],
    };
    state.activity = addActivity(
      addActivity([], [took, refused, { ...flagged, detail: JSON.stringify(detail) }]),
      [{ ...took, seq: 5, channel: "website", actor: "worker-2" }, refused],
    );

    const text = paneText(feedContent(state, NOW, 100, false), 100);

    expect(text.match(/syn tried #2 → held by worker-1/g)).toHaveLength(1);
    expect(text.indexOf("Initial note")).toBeLessThan(text.indexOf("worker-1 took #2"));
    expect(text.indexOf("worker-1 took #2")).toBeLessThan(text.indexOf("guard flagged"));
    expect(text).toContain("worker-1 · secret");
    expect(text).not.toContain("0.95");
    expect(text).not.toContain("worker-2 took");
  });

  test("only the owner sees scoped guard rejections and take refusals", () => {
    const board = snapshot();
    const state = initialState(false);
    state.snapshot = board;
    state.channel = {
      name: "general",
      selected: null,
      scroll: 0,
      newCount: 0,
      error: null,
      threads: [],
    };

    const detail: GuardDetail = {
      op: "post",
      mode: "enforce",
      findings: [{ check: "secret", score: 0.95, source: "test" }],
      model: null,
      error: null,
    };

    const blocked = { ...event(3, "guard.blocked", "all"), detail: JSON.stringify(detail) };

    const unavailable = {
      ...event(4, "guard.unavailable", "all"),
      actor: "worker-2",
      detail: JSON.stringify({ ...detail, findings: [], outcome: "blocked" }),
    };

    const unscoped = { ...blocked, seq: 5, channel: null, actor: "quiet-worker" };

    const refused = {
      ...event(6, "task.take_refused", "all"),
      task: task(2, "taken", "worker-3"),
      detail: "worker-3",
    };

    board.pending = [blocked, unavailable, unscoped];
    state.activity = addActivity([], [blocked, refused]);

    const feed = () => paneText(feedContent(state, NOW, 110, false), 110);
    const pings = () => paneText(pingContent(state, NOW, 110, false), 110);

    expect(
      feed().match(/guard blocked a post by worker-1 · secret · nothing stored/g),
    ).toHaveLength(1);
    expect(feed()).toContain("guard unchecked a post by worker-2");
    expect(feed()).toContain("worker-1 tried #2 → held by worker-3");
    expect(feed()).not.toContain("0.95");
    expect(feed()).not.toContain("quiet-worker");
    expect(pings()).toContain("! guard blocked · secret 0.95");
    expect(pings()).toContain("#general · Nothing was stored.");
    expect(pings()).toContain("refused it (onError=block)");

    board.status.me.role = "worker";
    expect(feed()).toContain("This is the very beginning of #general.");
    expect(pings()).toContain("Nothing needs you.");
  });

  test("all ping reasons show the actual message, task update, or guard outcome", () => {
    const state = initialState(false);
    const board = snapshot();
    const done = { ...task(4, "done"), note: "docs/setup.md" };
    const stale = { ...task(5, "taken", "worker-2"), stale: true };

    const detail: GuardDetail = {
      op: "post",
      mode: "enforce",
      findings: [{ check: "secret", score: 0.95, source: "test" }],
      model: null,
      error: null,
    };

    board.more = true;
    board.tasks = [done, stale];
    board.pending = [
      {
        ...event(1, "message.posted", "mention"),
        message: message(1, "worker-1", "@syn actual text"),
      },
      { ...event(2, "message.posted", "dm"), message: message(2, "worker-1", "Private note") },
      {
        ...event(3, "message.posted", "thread"),
        message: { ...message(3, "worker-1", "Thread note"), root: 1 },
      },
      { ...event(4, "task.done", "task"), task: done },
      { ...event(5, "guard.blocked", "guard"), channel: null, detail: JSON.stringify(detail) },
      {
        ...event(6, "guard.flagged", "guard"),
        message: message(6, "worker-1", ""),
        detail: JSON.stringify(detail),
      },
      {
        ...event(7, "guard.unavailable", "guard"),
        channel: null,
        detail: JSON.stringify({ ...detail, findings: [] }),
      },
    ];
    state.snapshot = board;

    const text = paneText(pingContent(state, NOW, 100, false), 100);

    expect(text).toContain("@ worker-1  mention · #general · #1");
    expect(text).toContain("@syn actual text");
    expect(text).toContain("» worker-1  direct message");
    expect(text).toContain("↩ worker-1  thread reply · #1");
    expect(text).toContain("◆ #4 done  task update");
    expect(text).toContain("→ docs/setup.md");
    expect(text).toContain("~ #5 is stale");
    expect(text).toContain("! guard blocked · secret 0.95 · worker-1");
    expect(text).toContain("secret 0.95");
    expect(text).toContain("Nothing was stored.");
    expect(text).toContain("! guard flagged · secret 0.95 · worker-1");
    expect(text).toContain("#general · Report mode: it was posted.");
    expect(text).toContain("! guard unchecked · worker-1");
    expect(text).toContain("refused it (onError=block)");
    expect(text).toContain("more waiting: read them with beachbar inbox");

    for (const [width, narrow] of [
      [46, true],
      [100, false],
    ] as const) {
      const pane = pingContent(state, NOW, width, narrow);
      const positions = [...pane.anchors.values()];

      expect(pane.lines[positions[0] ?? -1]?.selected).toBe(true);
      expect(pane.lines[positions[0] ?? -1]?.bar).toBe("accent");
      expect(
        pane.lines.filter((entry) => entry.selected).every((entry) => entry.bar === "accent"),
      ).toBe(true);

      for (const index of positions.slice(1)) {
        expect(pane.lines[index - 1]?.spans.map(({ text }) => text).join("")).toBe("");
      }
    }
  });

  test("task chips use short identities, cell limits and one space, with a separate result", () => {
    const state = initialState(false);
    state.snapshot = snapshot();

    const held = {
      ...task(1, "taken", "worker-1/reviewer"),
      assignee: `worker-2/${"界".repeat(20)}`,
    };

    const done = { ...task(2, "done"), note: "docs/setup.md" };
    const root = message(1, "worker-1", held.brief);
    const finished = { ...message(2, "worker-2", done.brief), createdAt: root.createdAt + 1 };
    state.channel = {
      name: "general",
      selected: null,
      scroll: 0,
      newCount: 0,
      error: null,
      threads: [
        { root, task: held, replies: 0, lastAt: NOW },
        { root: finished, task: done, replies: 1, lastAt: NOW },
      ],
    };

    const pane = feedContent(state, NOW, 120, false);
    const chips = pane.lines.flatMap((entry) => entry.spans.filter(({ role }) => role === "chip"));
    const text = paneText(pane, 120);

    expect(chips.map(({ text }) => text)).toContain(" holder=reviewer ");
    expect(chips.every(({ text }) => cells(text) <= 24)).toBe(true);
    expect(text).not.toContain("Today");
    expect(pane.starts?.[0]).toBe(pane.anchors.get("thread:1"));
    expect(text).toContain("state=taken   holder=reviewer   for=界");
    expect(text).toContain("result  docs/setup.md");
    expect(chips.map(({ text }) => text.trim())).not.toContain("result");

    const stateChip = chips.find(({ text }) => text === " state=taken ");
    const row = pane.lines.find((entry) => entry.spans.some((part) => part === stateChip));
    const index = row?.spans.findIndex((part) => part === stateChip) ?? -1;
    expect(row?.spans[index + 1]).toEqual({ text: " ", role: "text" });
  });

  test("Active groups tasks into Needs you, Taken and Open", () => {
    const state = initialState(false);
    const board = snapshot();

    board.tasks = [
      task(1, "open"),
      { ...task(2, "open"), assignee: "syn" },
      { ...task(3, "taken", "worker-1"), stale: true },
      task(4, "taken", "worker-2"),
      { ...task(5, "open"), assignee: "worker-2" },
    ];
    state.snapshot = board;

    const text = paneText(taskContent(state, NOW, 46, true), 46);

    const groups = text.split("\n").map((entry) => entry.trim());

    expect(groups.filter((entry) => ["Needs you", "Taken", "Open"].includes(entry))).toEqual([
      "Needs you",
      "Taken",
      "Open",
    ]);
    expect(text.indexOf("#2")).toBeLessThan(text.indexOf("#1"));
    expect(text.indexOf("#3")).toBeLessThan(text.indexOf("\n Taken"));
    expect(text.indexOf("#4")).toBeLessThan(text.indexOf("\n Open"));
    expect(text.indexOf("#5")).toBeGreaterThan(text.indexOf("\n Open"));
    expect(text).toContain("for=syn");
    expect(text).toContain("t take");
  });

  test("done-only boards show the hidden count and Done opens newest results", () => {
    const state = initialState(false);
    const board = snapshot();
    board.tasks = Array.from({ length: 11 }, (_, index) => ({
      ...task(index + 1, "done"),
      settledAt: NOW - (10 - index) * MINUTE,
      note: "docs/rate-limits.md",
    }));
    state.snapshot = board;
    state.doneStatus = "ready";

    const active = paneText(taskContent(state, NOW, 46, true), 46).replace(/\s+/g, " ");
    expect(active).toContain("No active tasks. 11 done: press f to show them.");
    state.taskFilter = "done";
    const done = taskContent(state, NOW, 90, false);

    expect([...done.anchors.keys()][0]).toBe("task:11");
    expect(done.header[0]?.spans).toContainEqual({
      text: "done 11",
      role: "heading",
      bold: true,
      underline: true,
      action: { kind: "filter", filter: "done" },
    });
    expect(done.lines.flatMap((entry) => entry.spans)).toContainEqual({
      text: "o reopen",
      role: "muted",
      action: { kind: "task-action", action: "reopen" },
    });
    expect(paneText(done, 90)).toContain("result  docs/rate-limits.md");
  });
});
