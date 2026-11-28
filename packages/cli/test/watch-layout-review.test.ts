import { describe, expect, test } from "bun:test";

import type { Task } from "@beachside-internal/beachbar-protocol";

import { cells } from "../src/watch/cells";
import { type WatchState, initialState } from "../src/watch/model";
import { frameText, render } from "../src/watch/ui/presentation";

const NOW = Date.UTC(2026, 10, 27, 20, 32);

function watch(): WatchState {
  const state = initialState(false);

  state.connection = "live";
  state.snapshot = {
    status: {
      board: {
        id: "b_test",
        name: "my-local-board",
        archived: false,
        settings: {
          staleMinutes: 15,
          workerTasks: false,
          guard: { mode: "off", checks: ["secret"], threshold: 0.7, onError: "allow" },
        },
      },
      me: { name: "worker-1", role: "worker", tokenExpiresAt: null, status: null },
      holding: [],
      assigned: [],
      pending: 0,
      openTasks: 0,
      cursor: 0,
    },
    pending: [],
    tasks: [],
    tasksCapped: false,
    agents: [],
    channels: [{ name: "general", visibility: "open", createdBy: "owner", members: [] }],
    more: false,
  };

  return state;
}

function held(holder: string): Task {
  return {
    id: 42,
    channel: "general",
    state: "taken",
    brief: "Update the docs",
    createdBy: "owner",
    assignee: null,
    holder,
    takenAt: NOW,
    settledAt: null,
    note: null,
    stale: false,
    replies: 0,
  };
}

function jump(state: WatchState, task: Task): void {
  state.jump = {
    query: "",
    resultsFocused: true,
    index: 0,
    results: [
      {
        group: "Tasks",
        key: "task:42",
        label: "#42 Update the docs",
        target: { kind: "thread", id: 42, task },
      },
      {
        group: "Agents",
        key: "agent:worker-1/reviewer",
        label: "worker-1/reviewer",
        target: { kind: "agent", name: "worker-1/reviewer" },
      },
    ],
  };
}

function ownerPreview(): WatchState {
  const state = watch();
  const snapshot = state.snapshot;

  if (snapshot === null) throw new Error("Expected a board snapshot");

  snapshot.status.me.name = "owner";
  snapshot.status.me.role = "owner";
  snapshot.agents = [
    { name: "owner", role: "owner", presence: "online", lastSeen: NOW, status: null, holding: [] },
    {
      name: "local-lead",
      role: "lead",
      presence: "online",
      lastSeen: NOW,
      status: null,
      holding: [],
    },
    {
      name: "worker",
      role: "worker",
      presence: "online",
      lastSeen: NOW,
      status: null,
      holding: [],
    },
    {
      name: "worker/content",
      role: "worker",
      presence: "away",
      lastSeen: NOW,
      status: null,
      holding: [],
    },
  ];

  const root = {
    id: 43,
    channel: "general",
    root: null,
    author: "worker",
    role: "worker" as const,
    kind: "note" as const,
    body: "@owner Short preview",
    createdAt: NOW,
    deleted: false,
  };

  snapshot.pending.push({
    seq: 1,
    ts: NOW,
    type: "message.posted",
    actor: "worker",
    channel: "general",
    message: root,
    task: null,
    detail: null,
    reason: "mention",
  });
  state.channel = {
    name: "general",
    threads: [{ root, task: null, replies: 0, lastAt: NOW }],
    error: null,
    selected: null,
    newCount: 0,
    scroll: 0,
  };
  state.threadId = root.id;
  state.thread = { root, task: null, replies: [] };

  return state;
}

describe("Watch pane framing", () => {
  test("uses the context hint table and bold keys on surface chrome", () => {
    const state = ownerPreview();

    if (state.snapshot === null) throw new Error("Expected a board snapshot");

    state.snapshot.status.me.name = "syn";

    const wide = render(state, NOW, 170, 36);
    const footer = wide.lines.at(-1)?.spans ?? [];

    expect(frameText(wide).split("\n").at(-1)).toMatch(
      /^ ● live syn on my-local-board +↑↓ move  ⏎ open  tab focus  r reply  n new  \? help$/,
    );
    expect(footer.every(({ background }) => background === "surface")).toBe(true);
    expect(footer).toContainEqual(expect.objectContaining({ text: "⏎", role: "text", bold: true }));
    expect(footer).toContainEqual(expect.objectContaining({ text: " open", role: "muted" }));

    const narrow = frameText(render(state, NOW, 46, 36))
      .split("\n")
      .at(-1);

    expect(narrow).toMatch(/^ ● syn +↑↓  ⏎ open  r reply  n new  \? help$/);

    state.helpScroll = 0;

    const overlay = frameText(render(state, NOW, 170, 36))
      .split("\n")
      .at(-1);

    expect(overlay).toMatch(/^ ● live syn on my-local-board +esc close$/);
  });

  test("groups the singular ping badge with the narrow header and uses an in-card cursor", () => {
    const state = ownerPreview();
    state.threadId = null;
    state.thread = null;

    const frame = render(state, NOW, 46, 36);
    const rows = frameText(frame).split("\n");

    expect(rows[0]).toMatch(/^ my-local-board  #general▾ +1 ping +●$/);
    expect(rows.some((row) => row.startsWith("▌worker"))).toBe(true);
  });

  test.each([46, 100, 120, 170])("applies the same thread framing at %i columns", (width) => {
    const state = ownerPreview();
    state.screen = "thread";
    state.threadFrom = "channel";
    state.focus = "thread";
    const rows = frameText(render(state, NOW, width, 36)).split("\n");
    const headerRow = width < 100 ? 1 : 0;
    const column = width < 100 ? 0 : width < 150 ? 1 : 2;
    const header = rows[headerRow]?.split("│")[column] ?? "";
    const rule = rows[headerRow + 1]?.split("│")[column] ?? "";
    const gap = rows[headerRow + 2]?.split("│")[column] ?? "";

    expect(header).toMatch(/^ Thread +(?:· #general|#general · #43) +(?:esc|×) *$/);
    expect(rule).toMatch(/^─+$/);
    expect(gap.trim()).toBe("");

    if (width < 100) {
      expect(header).not.toContain("#43");
      expect(rows[0]).toContain("#43");
      expect(rows[0]).not.toContain("▾");
    }
  });

  test("uses independent ping and focus treatments in the split layout", () => {
    const state = ownerPreview();
    state.screen = "thread";
    state.threadFrom = "channel";
    state.focus = "thread";
    state.threadIndex = 1;

    if (state.thread === null) throw new Error("Expected a fixture thread");

    state.thread.replies = [{ ...state.thread.root, id: 43, root: 42, body: "First reply" }];

    const width = 170;
    const frame = render(state, NOW, width, 36);
    const columns = frame.lines.flatMap((entry) => entry.spans);

    expect(columns).toContainEqual(expect.objectContaining({ text: "▌", role: "ping" }));
    expect(
      columns.find(({ text, role }) => text === "▌" && role === "ping")?.background,
    ).toBeUndefined();
    expect(columns).toContainEqual(
      expect.objectContaining({ text: "▌", role: "accent", background: "cursor" }),
    );
    expect(
      columns.filter(({ text }) => text === "│").every(({ background }) => background !== "cursor"),
    ).toBe(true);
    expect(frameText(frame)).not.toContain("Message #general");
    expect(frameText(frame).split("\n").at(-1)).toMatch(/^ ● live owner on my-local-board /);

    state.focus = "feed";
    const focused = render(state, NOW, width, 36).lines.flatMap((entry) => entry.spans);

    expect(focused).toContainEqual(
      expect.objectContaining({ text: "▌", role: "ping", background: "cursor" }),
    );
    expect(focused).toContainEqual(expect.objectContaining({ text: "▌", role: "muted" }));
  });

  test("marks open destinations in the sidebar without extending keyboard focus", () => {
    const state = ownerPreview();
    state.screen = "pings";

    const frame = render(state, NOW, 120, 30);
    const rows = frameText(frame).split("\n");
    const sidebar = rows.find((row) => row.trimStart().startsWith("▌@ Pings"));

    expect(sidebar).toBeDefined();
    expect(rows.some((row) => row.trimStart().startsWith("@1"))).toBe(false);
    expect(
      rows
        .find((row) => row.includes("◆ Tasks"))
        ?.split("│")[0]
        ?.trim(),
    ).toBe("◆ Tasks");
  });

  test("renders task filters, agent history controls, and a one-line channel form", () => {
    const state = ownerPreview();
    const snapshot = state.snapshot;

    if (snapshot === null) throw new Error("Expected a board fixture");

    const task = held("worker");
    const worker = snapshot.agents.find((agent) => agent.name === "worker");

    if (worker === undefined) throw new Error("Expected a worker fixture");

    snapshot.tasks.push(task);
    worker.holding = [task.id];
    state.screen = "tasks";
    state.taskFilter = "active";

    const tasks = render(state, NOW, 46, 32);

    expect(tasks.lines.flatMap((entry) => entry.spans)).toContainEqual(
      expect.objectContaining({
        text: "active 1",
        role: "heading",
        bold: true,
        underline: true,
        shortcut: { key: "1" },
      }),
    );

    state.screen = "agent";
    state.agent = { name: worker.name, messages: [], error: null, loading: false, next: null };

    const profile = frameText(render(state, NOW, 120, 32));

    expect(profile).toContain("last seen");
    expect(profile).toContain("Holding");
    expect(profile).toContain("#42");
    expect(profile).toContain("n message  ^K jump  ? help");

    state.screen = "channels";
    state.action = { kind: "input", form: { action: "createChannel", title: "New channel" } };
    const form = render(state, NOW, 46, 32);

    expect(frameText(form)).toContain("New channel");
    expect(form.input).toMatchObject({ kind: "composer", height: 1, placeholder: "Channel name" });
  });

  test("starts an overflowing channel viewport at a whole card", () => {
    const state = ownerPreview();
    const preview = state.channel?.threads?.[0];

    if (!state.channel || !preview) throw new Error("Expected a feed item");

    state.channel.threads = Array.from({ length: 5 }, (_, index) => ({
      ...preview,
      root: {
        ...preview.root,
        id: index + 1,
        author: `worker-${index + 1}`,
        body: Array.from({ length: 5 }, () => "Preview content.").join("\n"),
      },
    }));
    state.thread = null;
    state.threadId = null;

    const text = frameText(render(state, NOW, 46, 16)).split("\n");

    expect(text[3]).toMatch(/^▌worker-5 /);
    expect(text[5]).toBe("▌Preview content.");

    const short = frameText(render(state, NOW, 46, 14)).split("\n");

    expect(short[3]).toMatch(/^▌worker-5 /);
  });

  test("uses one full-width sidebar jump field and shows the owner's identity once", () => {
    const frame = render(ownerPreview(), NOW, 120, 36);
    const text = frameText(frame);
    const jump = frame.lines.find((row) => row.spans.some((part) => part.text.includes("Jump to")));

    expect(text).toContain("owner (you)");
    expect(text).toContain("○ └ content");
    expect(text).not.toContain("owner · owner");
    expect(text).not.toContain("owner (owner)");
    expect(text).toMatch(/LEAD *│/);
    expect(
      jump?.spans.some((part) => Boolean(part.text.match(/^ +$/)) && part.background === "chip"),
    ).toBe(true);
    expect(jump?.spans.find((part) => part.text.includes("^K"))?.background).toBe("chip");
  });

  test("uses action-specific placeholders and keeps the composer title in the border", () => {
    const state = ownerPreview();

    state.action = {
      kind: "input",
      form: { title: "Message #general", action: "post", channel: "general" },
    };
    const post = render(state, NOW, 46, 36);

    expect(post.input?.placeholder).toBe("Write a message…");
    expect(frameText(post)).toContain("╭ Message #general");

    state.screen = "thread";
    state.threadFrom = "channel";
    state.action = { kind: "input", form: { title: "Reply as owner", action: "reply", id: 43 } };
    const reply = render(state, NOW, 170, 44);

    expect(reply.input?.placeholder).toBe("Write a reply…");
    expect(frameText(reply)).toContain("╭ Reply as owner");
  });
});

describe("Watch visual feedback", () => {
  test("narrow Sidebar names the screen with a single board label and a back affordance", () => {
    const state = watch();
    state.screen = "sidebar";

    const text = frameText(render(state, NOW, 46, 28));

    expect(text.split("\n")[0]).toContain("my-local-board  ← Sidebar");
    expect(text.split("\n")[0]).not.toContain("#general");
    expect(text.match(/my-local-board/g)).toHaveLength(1);
    expect(text.match(/←/g)).toHaveLength(1);

    const board = state.snapshot?.status.board;

    if (board === undefined) throw new Error("The board fixture did not load");
    board.name = "a".repeat(48);

    expect(frameText(render(state, NOW, 46, 28)).split("\n")[0]).toContain("…  ← Sidebar");
  });

  test.each([46, 160])("keeps read-only navigation hints at %i columns", (width) => {
    const state = watch();

    const status = frameText(render(state, NOW, width, 28))
      .split("\n")
      .at(-1);

    expect(status).toContain("read-only (worker)");
    expect(status).toContain(width === 46 ? "↑↓  ? help" : "↑↓ move  ⏎ open");
    expect(status).toEndWith("? help");
    expect(status).not.toContain("--board");
    expect(status).not.toContain("r reply");

    const short = frameText(render(state, NOW, width, 12))
      .split("\n")
      .at(-1);

    expect(short).toContain("●");
    expect(short).toContain("read-only (worker)");
    expect(short).not.toContain("↑↓ move");

    state.helpScroll = 0;
    expect(frameText(render(state, NOW, width, 28))).toContain(
      "Use --board <name> to watch as yourself.",
    );
  });

  test.each([46, 160])(
    "right-aligns task state and displays short agent names at %i columns",
    (width) => {
      const state = watch();
      jump(state, held("worker-1"));

      const frame = render(state, NOW, width, 28);
      const text = frameText(frame);

      const taskRow = frame.lines.find((entry) =>
        entry.spans.some((part) => part.text.includes("#42")),
      );

      const taskText = taskRow?.spans.map((part) => part.text).join("") ?? "";

      expect(taskText).toContain("◆ #42 Update");
      expect(taskText).toMatch(width < 100 ? /taken │/ : /taken +worker-1 │/);
      expect(taskRow?.spans).toContainEqual(
        expect.objectContaining({ text: "◆ ", role: "positive" }),
      );
      expect(taskRow?.spans).toContainEqual(
        expect.objectContaining({ text: "taken", role: "positive", background: "cursor" }),
      );
      expect(taskRow?.spans.some((part) => part.text === "▌")).toBe(true);
      expect(text).toContain("reviewer via worker-1");
      expect(text).not.toContain("worker-1/reviewer");
      expect(text.match(/↑↓ move  ⇥ group  ⏎ open  esc close/g)).toHaveLength(1);
      expect(text.split("\n").at(-1)).not.toContain("↑↓");
      expect(frame.lines[0]?.spans.filter((part) => part.dim)).not.toHaveLength(0);
      expect(taskRow?.spans.find((part) => part.text === "taken")?.dim).toBeUndefined();

      for (const row of frame.lines) {
        expect(row.spans.reduce((width, part) => width + cells(part.text), 0)).toBe(width);
      }
    },
  );

  test("clips an unusually long holder before it can hide the task ID", () => {
    const state = watch();
    jump(state, held("a".repeat(48)));

    const row = frameText(render(state, NOW, 160, 28))
      .split("\n")
      .find((entry) => entry.includes("#42"));

    expect(row).toContain("◆ #42");
    expect(row).toMatch(/taken +a+… │/);
  });

  test("uses short identities for taken and assigned task metadata", () => {
    const state = watch();
    const task = held("worker-1/reviewer");
    jump(state, task);

    const heldText = frameText(render(state, NOW, 160, 28));

    expect(heldText).toMatch(/taken +reviewer │/);
    expect(heldText).not.toContain("taken ·");

    jump(state, {
      ...task,
      state: "open",
      holder: null,
      assignee: "worker-2/builder",
      takenAt: null,
    });

    const openText = frameText(render(state, NOW, 160, 28));

    expect(openText).toMatch(/open +for builder │/);
    expect(openText).not.toContain("for worker-2");
    expect(frameText(render(state, NOW, 46, 28))).not.toContain("for builder");
  });

  test("keeps the owner's composer visible under Jump while only Jump has an editor", () => {
    const state = watch();
    const status = state.snapshot?.status;

    if (status === undefined) throw new Error("The board fixture did not load");

    status.me.role = "owner";
    jump(state, held("worker-1"));

    const frame = render(state, NOW, 46, 28);
    const query = frame.input;

    expect(query?.kind).toBe("jump");
    expect(frame.lines.flatMap((entry) => entry.spans)).toContainEqual(
      expect.objectContaining({ text: "Message #general", dim: true }),
    );
  });
});
