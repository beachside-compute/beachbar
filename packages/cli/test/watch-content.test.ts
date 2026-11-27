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
import { type Snapshot, initialState } from "../src/watch/model";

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
    const taken = task(4, "taken", "worker-1");

    board.pending = [{ ...event(1, "message.posted", "mention"), message: third }];
    state.snapshot = board;
    state.channel = {
      name: "general",
      selected: 7,
      scroll: 0,
      newCount: 0,
      error: null,
      threads: [
        { root: third, task: null, replies: 0, lastAt: NOW },
        { root: second, task: taken, replies: 2, lastAt: NOW - 2 * MINUTE },
        { root: first, task: null, replies: 0, lastAt: first.createdAt },
      ],
    };

    const pane = feedContent(state, NOW, 46, true);
    const text = paneText(pane, 46);
    const spans = records(pane).flatMap((row) => row.spans);

    expect(text).toContain("Yesterday");
    expect(text).toContain("Today");
    expect(text).toContain("3 threads · 1 task");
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
    expect(spans).toContainEqual({ text: "2 replies", role: "heading", underline: true });
    expect(pane.lines[pane.anchors.get("thread:7") ?? -1]?.bar).toBe("mention");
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

      expect(pane.lines[pane.anchors.get("message:2") ?? -1]?.bar).toBe("mention");

      for (const row of text.split("\n")) {
        expect(cells(row)).toBeLessThanOrEqual(width);
      }
    }

    expect(paneText(threadContent(state, NOW, 56, false), 56)).toContain("d delete");
    board.status.board.archived = true;
    expect(paneText(threadContent(state, NOW, 56, false), 56)).not.toContain("d delete");
  });

  test("the feed shows live channel activity in timestamp order without guard scores", () => {
    const state = initialState(false);
    const root = message(2, "worker-1", "Initial note");
    const took = { ...event(2, "task.taken", "all"), ts: root.createdAt + 1 };
    const flagged = { ...event(3, "guard.flagged", "guard"), ts: root.createdAt + 2 };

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
      threads: [{ root, task: null, replies: 0, lastAt: NOW }],
    };
    state.activity = [
      {
        key: "activity:e3",
        at: flagged.ts,
        target: 2,
        text: "",
        channel: "general",
        event: { ...flagged, detail: JSON.stringify(detail) },
      },
      {
        key: "activity:e2",
        at: took.ts,
        target: 2,
        text: "worker-1 took #2",
        channel: "general",
        event: took,
      },
      {
        key: "activity:refused:1",
        at: took.ts,
        target: 2,
        text: "syn tried #2 → held by worker-1",
        channel: "general",
      },
      {
        key: "activity:e1",
        at: took.ts,
        target: 2,
        text: "Wrong channel",
        channel: "website",
        event: took,
      },
    ];

    const text = paneText(feedContent(state, NOW, 100, false), 100);

    expect(text).toContain("syn tried #2 → held by worker-1");
    expect(text.indexOf("Initial note")).toBeLessThan(text.indexOf("worker-1 took #2"));
    expect(text.indexOf("worker-1 took #2")).toBeLessThan(text.indexOf("guard flagged"));
    expect(text).toContain("worker-1 · secret");
    expect(text).not.toContain("0.95");
    expect(text).not.toContain("Wrong channel");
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
    expect(text).toContain("# #4 done  task update");
    expect(text).toContain("→ docs/setup.md");
    expect(text).toContain("~ #5 is stale");
    expect(text).toContain("! guard blocked a post by worker-1");
    expect(text).toContain("secret 0.95");
    expect(text).toContain("Nothing was stored.");
    expect(text).toContain("! guard flagged worker-1's post");
    expect(text).toContain("Report mode: it was posted.");
    expect(text).toContain("! guard unchecked worker-1's post");
    expect(text).toContain("refused it (onError=block)");
    expect(text).toContain("more waiting: read them with beachbar inbox");
  });

  test("assigned and stale tasks appear first with a rendered Needs you group", () => {
    const state = initialState(false);
    const board = snapshot();

    board.tasks = [task(1, "open"), { ...task(2, "open"), assignee: "syn" }];
    state.snapshot = board;

    const text = paneText(taskContent(state, NOW, 46, true), 46);

    expect(text.indexOf("Needs you")).toBeGreaterThan(-1);
    expect(text.indexOf("#2")).toBeLessThan(text.indexOf("#1"));
    expect(text).toContain("for=syn");
    expect(text).toContain("t take");
  });
});
