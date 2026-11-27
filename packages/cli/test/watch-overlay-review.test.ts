import { describe, expect, test } from "bun:test";

import type { Status, Task } from "@beachside-internal/beachbar-protocol";

import { mount } from "../src/watch/app";
import { cells } from "../src/watch/cells";
import { WatchController } from "../src/watch/controller";
import { type WatchState, initialState } from "../src/watch/model";
import { loadTheme } from "../src/watch/theme";
import { frameText, render } from "../src/watch/view";

const NOW = Date.UTC(2026, 10, 27, 20, 32);

function status(): Status {
  return {
    board: {
      id: "b_test",
      name: "overlay-board",
      archived: false,
      settings: {
        staleMinutes: 15,
        workerTasks: false,
        guard: { mode: "off", checks: ["secret"], threshold: 0.7, onError: "allow" },
      },
    },
    me: { name: "owner", role: "owner", tokenExpiresAt: null, status: null },
    holding: [],
    assigned: [],
    pending: 0,
    openTasks: 0,
    cursor: 0,
  };
}

function watch(): WatchState {
  const state = initialState(false);

  state.snapshot = {
    status: status(),
    pending: [],
    tasks: [],
    tasksCapped: false,
    agents: [],
    channels: [{ name: "general", visibility: "open", createdBy: "owner", members: [] }],
    more: false,
  };

  return state;
}

function task(id: number, state: Task["state"], holder: string | null = null): Task {
  return {
    id,
    channel: "general",
    state,
    brief: "Include a long task brief to make the preview ellipsis visible on this palette row.",
    createdBy: "owner",
    assignee: null,
    holder,
    takenAt: holder === null ? null : NOW,
    settledAt: null,
    note: null,
    stale: false,
    replies: 0,
  };
}

describe("Watch overlay visual review", () => {
  test.each(["Jump to", "Watch help", "Task menu", "Reassign #42"])(
    "applies dim treatment outside %s and leaves overlay text bright",
    (title) => {
      const state = watch();

      switch (title) {
        case "Jump to":
          state.jump = { query: "", results: [], index: 0, resultsFocused: false };
          break;
        case "Watch help":
          state.helpScroll = 0;
          break;
        case "Task menu":
          state.action = { kind: "menu", title, choices: [], index: 0 };
          break;
        case "Reassign #42":
          state.assign = { id: 42, index: 0 };
          break;
      }

      const frame = render(state, NOW, 160, 30);
      const spans = frame.lines.flatMap((entry) => entry.spans);

      expect(spans).toContainEqual(
        expect.objectContaining({ text: "overlay-board", dim: true, background: "surface" }),
      );
      expect(spans).toContainEqual(
        expect.objectContaining({ text: ` ${title} `, role: "heading" }),
      );
      expect(spans.find((part) => part.text === ` ${title} `)?.dim).toBeUndefined();
    },
  );

  test.each([46, 160])(
    "aligns task states and truncates shared brief space at %i columns",
    (width) => {
      const state = watch();
      const tasks = [task(42, "taken", "a-long-agent-name"), task(43, "open"), task(44, "done")];

      state.jump = {
        query: "long",
        index: 0,
        resultsFocused: false,
        results: tasks.map((entry) => ({
          group: "Tasks",
          key: `task:${entry.id}`,
          label: `#${entry.id} ${entry.brief}`,
          target: { kind: "thread", id: entry.id, task: entry },
        })),
      };

      const frame = render(state, NOW, width, 32);

      const columns = tasks.map((entry) => {
        const row = frame.lines.find(({ spans }) =>
          spans.some((part) => part.text.includes(`#${entry.id} `)),
        );

        if (row === undefined) throw new Error(`Task #${entry.id} is missing from Jump`);

        const statusIndex = row.spans.findIndex((part) => part.text === entry.state);

        const brief = row.spans
          .slice(0, statusIndex)
          .map(({ text }) => text)
          .join("");

        expect(statusIndex).toBeGreaterThan(0);
        expect(brief).toContain("…");

        return {
          status: cells(brief + entry.state),
          ellipsis: cells(brief.slice(0, brief.indexOf("…"))),
        };
      });

      expect(columns[0]).toEqual(columns[1]);
      expect(columns[1]).toEqual(columns[2]);
    },
  );

  test("aligns the Help legend glyphs and fits owner action labels in a narrow pane", () => {
    const state = watch();
    state.helpScroll = 0;

    const help = frameText(render(state, NOW, 46, 36));
    const labels = ["Mention", "Direct message", "Thread reply", "Task update", "Guard event"];

    for (const label of labels) {
      const row = help.split("\n").find((line) => line.includes(label)) ?? "";

      expect(cells(row.split(label)[0] ?? "")).toBe(5);
    }

    expect(help).toContain("↩");
    expect(help).toContain("Reopen / reassign / delete");
  });

  test.each(["ocean", "terminal"])(
    "mutes %s colors and paints a single Jump field with a visible cursor",
    async (theme) => {
      const tui = await import("@opentui/core");
      const { createTestRenderer } = await import("@opentui/core/testing");

      await using setup = await createTestRenderer({ width: 160, height: 30, kittyKeyboard: true });

      const controller = new WatchController({
        status: async () => status(),
        tasks: async () => [],
        agents: async () => [],
        agentMessages: async () => [],
        channels: async () => [
          { name: "general", visibility: "open", createdBy: "owner", members: [] },
        ],
        threads: async () => [],
        inbox: async () => ({ events: [], cursor: 0, more: false }),
        thread: async () => {
          throw new Error("The overlay fixture does not have threads");
        },
        search: async () => [],
      });

      await controller.load();
      controller.state.focus = "sidebar";

      const app = mount(tui, setup.renderer, controller, loadTheme(theme, {}), null, () => {});
      await setup.renderOnce();

      const finds = (text: string) =>
        setup
          .captureSpans()
          .lines.flatMap((row) => row.spans)
          .find((part) => part.text.includes(text));

      const original = finds("overlay-board");
      const originalSelection = finds("Jump to…");
      expect(original?.fg).toBeDefined();
      expect(originalSelection?.bg).toBeDefined();

      await controller.key("?");
      app.redraw();
      await setup.renderOnce();

      const subdued = finds("overlay-board")?.fg;

      if (theme === "ocean") expect(subdued?.toInts().slice(0, 3)).toEqual([163, 168, 195]);
      else {
        expect(subdued?.intent).toBe("indexed");
        expect(subdued?.slot).toBe(8);
      }

      expect(finds("overlay-board")?.bg.toInts()).toEqual(original?.bg.toInts());
      expect(finds("Watch help")?.fg.toInts()).toEqual(original?.fg.toInts());
      expect(finds("Jump to…")?.bg.toInts()).toEqual(originalSelection?.bg.toInts());

      await controller.key("escape");
      await controller.key("k", true);
      app.redraw();
      await setup.renderOnce();

      const input = controller.frame(160, 30).input;
      const widget = setup.renderer.root.getRenderable("watch-jump");

      if (input === undefined || !(widget instanceof tui.InputRenderable))
        throw new Error("Jump input did not mount");

      expect(widget.showCursor).toBe(true);
      expect(widget.cursorStyle.style).toBe("line");
      expect(setup.captureSpans().cursor).toEqual([input.left + 1, input.top + 1]);

      const row = setup.captureSpans().lines[input.top];

      const jumpBackground =
        theme === "ocean" ? [30, 41, 80] : tui.RGBA.defaultForeground().toInts().slice(0, 3);

      let offset = 0;
      let field = 0;

      for (const part of row?.spans ?? []) {
        const size =
          Math.min(input.left + input.width, offset + part.width) - Math.max(input.left, offset);

        if (size > 0) {
          expect(part.bg.toInts().slice(0, 3)).toEqual(jumpBackground);
          field += size;
        }

        offset += part.width;
      }

      expect(field).toBe(input.width);

      await controller.key("escape");
      controller.state.action = {
        kind: "input",
        form: { action: "post", channel: "general", title: "Message #general" },
      };
      app.redraw();
      await setup.renderOnce();

      const composer = setup.renderer.root.getRenderable("watch-composer");

      if (!(composer instanceof tui.TextareaRenderable))
        throw new Error("Composer did not mount after closing Jump");

      const paneBackground =
        theme === "ocean" ? [15, 21, 40] : tui.RGBA.defaultBackground().toInts().slice(0, 3);

      expect(composer.backgroundColor.toInts().slice(0, 3)).toEqual(paneBackground);
    },
  );
});
