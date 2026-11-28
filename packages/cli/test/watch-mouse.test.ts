import { expect, test } from "bun:test";

import * as tui from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";

import { mount } from "../src/watch/app";
import { cells } from "../src/watch/cells";
import { WatchController } from "../src/watch/controller";
import { loadTheme } from "../src/watch/theme";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

async function watchWithMouse(width = 170, height = 36) {
  const terminal = await createTestRenderer({ width, height, useMouse: true, kittyKeyboard: true });
  const board = watchBoard();
  const copies: string[] = [];
  const taken: number[] = [];

  const controller = new WatchController(board.source, {
    writer: {
      ...board.writer,
      take: async (id) => {
        const task = (await board.source.tasks("all", null)).find((task) => task.id === id);

        if (id === null || task === undefined) throw new Error(`Unknown fixture task #${id}`);

        taken.push(id);

        return { ...task, holder: "syn", state: "taken", takenAt: WATCH_GALLERY_NOW };
      },
    },
    now: () => WATCH_GALLERY_NOW,
  });

  await controller.load();
  controller.connection("live");
  mount(tui, terminal.renderer, controller, loadTheme("ocean", {}), null, () => {}, {
    copy: (value) => {
      copies.push(value);

      return true;
    },
  });
  await terminal.renderOnce();

  return {
    terminal,
    controller,
    copies,
    taken,
    async [Symbol.asyncDispose]() {
      controller.stop();
      await terminal.dispose();
    },
  };
}

function locate(frame: string, label: string) {
  for (const [y, row] of frame.split("\n").entries()) {
    const offset = row.indexOf(label);

    if (offset >= 0) return { x: cells(row.slice(0, offset)), y };
  }

  throw new Error(`No ${label} in the Watch frame`);
}

test("a focused feed item opens only after two left clicks", async () => {
  await using watch = await watchWithMouse();
  const { terminal, controller } = watch;

  terminal.mockInput.pressTab();
  await terminal.waitFor(() => controller.state.focus === "sidebar");

  const { x, y } = locate(terminal.captureCharFrame(), "Rate limit notes");

  await terminal.mockMouse.click(x, y);
  await terminal.waitFor(() => controller.state.focus === "feed");
  expect(controller.state.screen).toBe("channel");

  await terminal.mockMouse.click(x, y);
  await terminal.waitFor(() => controller.state.screen === "thread");
  await controller.opened();

  expect(controller.state.thread?.root.body).toContain("Rate limit notes");
});

test("a reply link opens on its first focused click and the thread header closes it", async () => {
  await using watch = await watchWithMouse(170, 45);
  const { terminal, controller } = watch;
  const frame = await terminal.waitForFrame((text) => text.includes("4 replies"));
  const { x, y } = locate(frame, "4 replies");

  await terminal.mockMouse.click(x, y);
  await terminal.waitFor(() => controller.state.thread?.root.id === 4);

  const opened = await terminal.waitForFrame(
    (text) => text.includes("Thread") && text.includes("×"),
  );

  const close = locate(opened, "×");

  await terminal.mockMouse.click(close.x, close.y);
  await terminal.waitFor(() => controller.state.screen === "channel");
});

test("wheel scrolls the pane under the pointer without changing focus", async () => {
  await using watch = await watchWithMouse(170, 26);
  const { terminal, controller } = watch;

  terminal.mockInput.pressTab();
  await terminal.waitFor(() => controller.state.focus === "sidebar");

  const scroll = terminal.renderer.root.findDescendantById("watch-main:scroll");

  if (!(scroll instanceof tui.ScrollBoxRenderable)) throw new Error("Missing feed scroll box");

  const previous = scroll.scrollTop;
  const direction = previous > 0 ? "up" : "down";
  await terminal.mockMouse.scroll(scroll.x + 8, scroll.y + 5, direction);
  await terminal.waitFor(() => scroll.scrollTop !== previous);

  expect(controller.state.focus).toBe("sidebar");
});

test("feed pins a pending-thread hint below the top bar when a ping is out of view", async () => {
  await using watch = await watchWithMouse(46, 22);
  const { terminal, controller } = watch;
  const frame = await terminal.waitForFrame((text) => /pings? (?:above|below)/.test(text));
  const hint = frame.split("\n")[2]?.trim() ?? "";

  expect(hint).toMatch(/^[↑↓] \d+ pings? (?:above|below)$/);

  const { x, y } = locate(frame, hint);
  await terminal.mockMouse.click(x, y);
  await terminal.waitFor(() => controller.state.screen === "pings");
});

test("dragging message text selects it and y copies through the clipboard boundary", async () => {
  await using watch = await watchWithMouse();
  const { terminal, controller, copies } = watch;
  const { x, y } = locate(terminal.captureCharFrame(), "Rate limit notes");

  await terminal.mockMouse.drag(x, y, x + 12, y);
  const selection = terminal.renderer.getSelection()?.getSelectedText();

  expect(selection).toContain("Rate limit");
  expect(controller.state.screen).toBe("channel");

  terminal.mockInput.pressKey("y");
  await terminal.waitForFrame((frame) => frame.includes("copied"));

  expect(copies).toEqual([selection ?? ""]);
});

test("a drag that crosses a divider stays inside the originating pane", async () => {
  await using watch = await watchWithMouse();
  const { terminal } = watch;
  const { x, y } = locate(terminal.captureCharFrame(), "Rate limit notes");

  await terminal.mockMouse.drag(x + 12, y, 5, y);
  const selection = terminal.renderer.getSelection();

  expect(selection?.getSelectedText()).toContain("Rate limit");
  expect(selection?.focus.x).toBeGreaterThanOrEqual(31);
});

test("clicking a Take hint prompts before writing and still requires keyboard y", async () => {
  await using watch = await watchWithMouse(120, 36);
  const { terminal, controller, taken } = watch;

  terminal.mockInput.pressKey("t", { shift: true });
  await terminal.waitFor(() => controller.state.screen === "tasks");
  terminal.mockInput.pressKey("1");

  const frame = await terminal.waitForFrame((text) => text.includes("state=open"));

  const { x, y } = locate(
    frame
      .split("\n")
      .map((line) => (line.includes("◆ #5 ") ? line : ""))
      .join("\n"),
    "t take",
  );

  await terminal.mockMouse.click(x, y);
  await terminal.waitFor(() => controller.state.confirmation !== null);
  expect(taken).toEqual([]);

  terminal.mockInput.pressKey("y");
  await terminal.waitFor(() => taken.length > 0);

  expect(taken).toEqual([5]);
});

test("thread owner hints require confirmation and the narrow place opens the sidebar", async () => {
  await using watch = await watchWithMouse(46, 36);
  const { terminal, controller } = watch;
  const place = locate(terminal.captureCharFrame(), "#general");

  await terminal.mockMouse.click(place.x, place.y);
  await terminal.waitFor(() => controller.state.screen === "sidebar");

  terminal.mockInput.pressEscape();
  await terminal.waitFor(() => controller.state.screen === "channel");
  controller.openThread(4);
  await controller.opened();

  for (const [label, action] of [
    ["o clear hold", "reopen"],
    ["d delete", "delete"],
  ] as const) {
    const frame = await terminal.waitForFrame((text) => text.includes(label));
    const { x, y } = locate(frame, label);

    await terminal.mockMouse.click(x, y);
    await terminal.waitFor(() => controller.state.confirmation?.action === action);
    terminal.mockInput.pressKey("n");
    await terminal.waitFor(() => controller.state.confirmation === null);
  }

  const action = locate(terminal.captureCharFrame(), "A reassign");

  await terminal.mockMouse.click(action.x, action.y);
  const picker = await terminal.waitForFrame((text) => text.includes("anyone"));
  const row = locate(picker, "anyone");

  await terminal.mockMouse.click(row.x, row.y);
  await terminal.waitFor(() => controller.state.confirmation?.action === "assign");
});
