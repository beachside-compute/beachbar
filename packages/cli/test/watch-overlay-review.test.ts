import { describe, expect, test } from "bun:test";

import type { Message, Status, Task } from "@beachside-internal/beachbar-protocol";

import { mount } from "../src/watch/app";
import { cells } from "../src/watch/cells";
import { WatchController } from "../src/watch/controller";
import { type WatchState, initialState } from "../src/watch/model";
import { loadTheme } from "../src/watch/theme";
import { WatchOverlay } from "../src/watch/ui/overlay";
import { frameText, render } from "../src/watch/ui/presentation";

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
      expect(spans.some((part) => part.dim && part.background === "cursor")).toBe(false);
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

    const help = frameText(render(state, NOW, 46, 46));
    const labels = ["Mention", "Direct message", "Thread reply", "Task update", "Guard event"];

    for (const label of labels) {
      const row = help.split("\n").find((line) => line.includes(label)) ?? "";

      expect(cells(row.split(label)[0] ?? "")).toBe(5);
    }

    expect(help).toContain("↩");
    expect(help).toContain("Reopen / reassign / delete");
  });

  test("scrolls narrow Help with native rows and keeps its footer fixed", async () => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    await using setup = await createTestRenderer({ width: 46, height: 12 });
    const overlay = new WatchOverlay(tui, setup.renderer, () => {});
    setup.renderer.root.add(overlay.root);
    const state = watch();
    const theme = loadTheme("ocean", {});
    const scroll = overlay.root.findDescendantById("watch-overlay-results");

    if (!(scroll instanceof tui.ScrollBoxRenderable))
      throw new Error("Help scroller did not mount");

    state.helpScroll = 0;
    overlay.update(state, theme, undefined, NOW, 46, 12);
    await setup.renderOnce();
    const first = overlay.root.findDescendantById("watch-overlay-row:help:0");
    expect(first).toBeInstanceOf(tui.BoxRenderable);
    expect(scroll.scrollTop).toBe(0);

    state.helpScroll = 100;
    overlay.update(state, theme, undefined, NOW, 46, 12);
    await setup.renderOnce();
    expect(scroll.scrollTop).toBeGreaterThan(0);
    expect(scroll.scrollTop).toBe(overlay.helpScroll ?? -1);
    expect(overlay.root.findDescendantById("watch-overlay-row:help:0")).toBe(first);
    expect(setup.captureCharFrame()).toContain("Guard event");
    expect(setup.captureCharFrame()).toContain("esc close · ↑↓ scroll");
  });

  test.each(["ocean", "terminal"])(
    "renders %s overlays and can switch themes without losing a draft",
    async (theme) => {
      const tui = await import("@opentui/core");
      const { createTestRenderer } = await import("@opentui/core/testing");

      await using setup = await createTestRenderer({ width: 160, height: 30, kittyKeyboard: true });

      const taskCard = task(42, "taken", "worker");

      const message: Message = {
        id: taskCard.id,
        channel: "general",
        author: "worker",
        role: "worker",
        kind: "note",
        body: "Check `src/index.ts` @owner",
        root: null,
        deleted: false,
        createdAt: NOW,
      };

      const controller = new WatchController(
        {
          status: async () => status(),
          tasks: async (state) => (state === "taken" ? [taskCard] : []),
          agents: async () => [],
          agentMessages: async () => [],
          channels: async () => [
            { name: "general", visibility: "open", createdBy: "owner", members: [] },
          ],
          threads: async () => [{ root: message, task: taskCard, replies: 0, lastAt: NOW }],
          inbox: async () => ({
            events: [
              {
                seq: 1,
                ts: NOW,
                type: "message.posted",
                actor: "worker",
                channel: "general",
                message,
                task: null,
                reason: "mention",
                detail: null,
              },
            ],
            cursor: 0,
            more: false,
          }),
          thread: async () => {
            throw new Error("The overlay fixture does not have threads");
          },
          search: async () => [],
        },
        { now: () => NOW },
      );

      await controller.load();

      const app = mount(tui, setup.renderer, controller, loadTheme(theme, {}), null, () => {});
      await setup.renderOnce();

      const finds = (text: string) =>
        setup
          .captureSpans()
          .lines.flatMap((row) => row.spans)
          .find((part) => part.text.includes(text));

      if (theme === "ocean") {
        expect(finds("Check ")?.bg.toInts().slice(0, 3)).toEqual([23, 27, 42]);
        expect(finds("state=taken")?.bg.toInts().slice(0, 3)).toEqual([30, 41, 80]);
        expect(finds("src/index.ts")?.bg.toInts().slice(0, 3)).toEqual([30, 41, 80]);
        expect(finds("@owner")?.bg.toInts().slice(0, 3)).toEqual([30, 41, 80]);

        const picked = setup
          .captureSpans()
          .lines.find((row) => row.spans.some((part) => part.text.includes("Check ")));

        expect(
          picked?.spans
            .find((part) => part.text.includes("▌"))
            ?.fg.toInts()
            .slice(0, 3),
        ).toEqual([239, 79, 145]);
      }

      controller.state.focus = "sidebar";
      app.redraw();
      await setup.renderOnce();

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
      const dimmedSelection = finds("Jump to…");

      if (theme === "ocean") {
        expect(dimmedSelection?.bg.toInts()).not.toEqual(originalSelection?.bg.toInts());
      } else {
        expect(dimmedSelection?.fg.slot).toBe(8);
        expect(dimmedSelection?.bg.intent).toBe("default");
      }

      await controller.key("escape");
      await controller.key("k", true);
      app.redraw();
      await setup.renderOnce();

      const widget = setup.renderer.root.findDescendantById("watch-jump");

      if (!(widget instanceof tui.InputRenderable)) throw new Error("Jump input did not mount");

      const input = { left: widget.x, top: widget.y, width: widget.width };

      expect(widget.showCursor).toBe(true);
      expect(widget.cursorStyle.style).toBe("line");
      expect(setup.captureSpans().cursor).toEqual([input.left + 1, input.top + 1]);
      expect(setup.captureCharFrame()).toContain("#channel  @agent  #id  or words");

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
          const reverse = theme === "terminal" ? tui.TextAttributes.INVERSE : 0;
          expect(part.attributes & tui.TextAttributes.INVERSE).toBe(reverse);
          field += size;
        }

        offset += part.width;
      }

      expect(field).toBe(input.width);

      await setup.mockInput.typeText("gen");
      await setup.renderOnce();

      const typed = setup
        .captureSpans()
        .lines[input.top]?.spans.find(({ text }) => text.includes("gen"));

      expect(typed?.bg.toInts().slice(0, 3)).toEqual(jumpBackground);
      expect((typed?.attributes ?? 0) & tui.TextAttributes.INVERSE).toBe(
        theme === "terminal" ? tui.TextAttributes.INVERSE : 0,
      );

      await controller.key("escape");
      controller.state.action = {
        kind: "input",
        form: { action: "post", channel: "general", title: "Message #general" },
      };
      app.redraw();
      await setup.renderOnce();

      const composer = setup.renderer.root.findDescendantById("watch-main-composer-editor");

      if (!(composer instanceof tui.TextareaRenderable))
        throw new Error("Composer did not mount after closing Jump");

      const paneBackground =
        theme === "ocean" ? [15, 21, 40] : tui.RGBA.defaultBackground().toInts().slice(0, 3);

      expect(composer.backgroundColor.toInts().slice(0, 3)).toEqual(paneBackground);

      await setup.mockInput.typeText("A draft across themes");
      setup.mockInput.pressKey("t", { ctrl: true });
      await setup.renderOnce();

      expect(setup.captureCharFrame()).toContain("Watch theme");
      expect(setup.renderer.root.findDescendantById("watch-main-composer-editor")).toBeUndefined();

      setup.mockInput.pressArrow("down");

      if (theme === "terminal") setup.mockInput.pressArrow("down");

      setup.mockInput.pressEnter();
      await setup.renderOnce();

      const resumed = setup.renderer.root.findDescendantById("watch-main-composer-editor");
      const changedBackground = theme === "ocean" ? [20, 32, 43] : [30, 15, 36];

      if (!(resumed instanceof tui.TextareaRenderable)) throw new Error("Composer did not resume");

      expect(resumed.plainText).toBe("A draft across themes");
      expect(resumed.backgroundColor.toInts().slice(0, 3)).toEqual(changedBackground);
      expect(finds("overlay-board")?.fg.toInts().slice(0, 3)).not.toEqual(
        original?.fg.toInts().slice(0, 3),
      );

      setup.mockInput.pressKey("t", { ctrl: true });
      setup.mockInput.pressArrow("down");
      setup.mockInput.pressKey("t", { ctrl: true });
      await setup.renderOnce();

      const restored = setup.renderer.root.findDescendantById("watch-main-composer-editor");

      if (!(restored instanceof tui.TextareaRenderable))
        throw new Error("Cancel did not resume the composer");

      expect(restored.plainText).toBe("A draft across themes");
      expect(restored.backgroundColor.toInts().slice(0, 3)).toEqual(changedBackground);

      setup.mockInput.pressKey("t", { ctrl: true });
      setup.mockInput.pressArrow("up");

      if (theme === "terminal") setup.mockInput.pressArrow("up");

      setup.mockInput.pressEnter();
      await setup.renderOnce();

      const originalComposer = setup.renderer.root.findDescendantById("watch-main-composer-editor");

      if (!(originalComposer instanceof tui.TextareaRenderable))
        throw new Error("Switching back did not resume the composer");

      expect(originalComposer.plainText).toBe("A draft across themes");
      expect(originalComposer.backgroundColor.toInts().slice(0, 3)).toEqual(paneBackground);
    },
  );
});
