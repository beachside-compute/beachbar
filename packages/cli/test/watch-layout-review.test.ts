import { describe, expect, test } from "bun:test";

import type { Task } from "@beachside-internal/beachbar-protocol";

import { cells } from "../src/watch/cells";
import { type WatchState, initialState } from "../src/watch/model";
import { frameText, render } from "../src/watch/view";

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

describe("Watch visual feedback", () => {
  test("narrow Sidebar names the screen with a single board label and a back affordance", () => {
    const state = watch();
    state.screen = "sidebar";

    const text = frameText(render(state, NOW, 46, 28));

    expect(text.split("\n")[0]).toContain("my-local-board  Sidebar");
    expect(text.split("\n")[0]).not.toContain("#general");
    expect(text.match(/my-local-board/g)).toHaveLength(1);
    expect(text).toContain("← esc");

    const board = state.snapshot?.status.board;

    if (board === undefined) throw new Error("The board fixture did not load");
    board.name = "a".repeat(48);

    expect(frameText(render(state, NOW, 46, 28)).split("\n")[0]).toContain("…  Sidebar");
  });

  test.each([46, 160])("keeps read-only navigation hints at %i columns", (width) => {
    const state = watch();

    const status = frameText(render(state, NOW, width, 28))
      .split("\n")
      .at(-1);

    expect(status).toContain("read-only (worker)");
    expect(status).toContain("↑↓ move");
    expect(status).toContain("⏎ open");
    expect(status).toEndWith("?");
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
      expect(taskText).toMatch(/taken · worker-1 │/);
      expect(taskRow?.spans).toContainEqual(
        expect.objectContaining({ text: "◆ ", role: "positive" }),
      );
      expect(taskRow?.spans).toContainEqual(
        expect.objectContaining({ text: "taken", role: "positive", background: "selected" }),
      );
      expect(taskRow?.spans.some((part) => part.text === "▌")).toBe(false);
      expect(text).toContain("reviewer via worker-1");
      expect(text).not.toContain("worker-1/reviewer");
      expect(text.match(/tab group/g)).toHaveLength(1);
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

    const row = frameText(render(state, NOW, 46, 28))
      .split("\n")
      .find((entry) => entry.includes("#42"));

    expect(row).toContain("◆ #42");
    expect(row).toMatch(/taken · a+… │/);
  });

  test("uses short identities for taken and assigned task metadata", () => {
    const state = watch();
    const task = held("worker-1/reviewer");
    jump(state, task);

    const heldText = frameText(render(state, NOW, 46, 28));

    expect(heldText).toContain("taken · reviewer │");
    expect(heldText).not.toContain("taken · worker-1");

    jump(state, {
      ...task,
      state: "open",
      holder: null,
      assignee: "worker-2/builder",
      takenAt: null,
    });

    const openText = frameText(render(state, NOW, 46, 28));

    expect(openText).toContain("open · for builder │");
    expect(openText).not.toContain("open · for worker-2");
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
