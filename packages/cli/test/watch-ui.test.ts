import { expect, test } from "bun:test";

import * as tui from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";

import { mount } from "../src/watch/app";
import { WatchController } from "../src/watch/controller";
import { sidebarRows } from "../src/watch/model";
import { loadTheme } from "../src/watch/theme";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

test("native Watch keeps pane dividers and retained items through resizing", async () => {
  const board = watchBoard();

  const controller = new WatchController(board.source, {
    writer: board.writer,
    now: () => WATCH_GALLERY_NOW,
  });

  const theme = loadTheme("ocean", {});

  await using terminal = await createTestRenderer({ width: 46, height: 36, kittyKeyboard: true });

  try {
    await controller.load();
    controller.connection("live");
    mount(tui, terminal.renderer, controller, theme, null, () => {});

    const root = terminal.renderer.root.findDescendantById("beachbar-watch");
    expect(root).toBeInstanceOf(tui.BoxRenderable);
    expect(root?.findDescendantById("watch-main:scroll")).toBeInstanceOf(tui.ScrollBoxRenderable);

    const id = `watch-main:item:thread:${board.threadId}`;
    const firstItem = root?.findDescendantById(id);

    expect(firstItem).toBeInstanceOf(tui.BoxRenderable);

    for (const width of [40, 46, 99, 100, 149, 150, 200]) {
      terminal.resize(width, 36);
      await terminal.renderOnce();

      const frame = terminal.captureCharFrame().split("\n");

      if (width < 100) {
        expect(frame[0]).toContain("#general");
        expect(frame[1]?.trim()).toBe("─".repeat(width));
      } else {
        expect(frame[0]?.[30]).toBe("│");
      }

      expect(root?.findDescendantById(id)).toBe(firstItem);
    }

    terminal.mockInput.pressTab();
    await terminal.waitFor(() => controller.state.focus === "sidebar");
    expect(terminal.renderer.currentFocusedRenderable?.id).toBe("watch-sidebar");

    const selectedSidebar = () => sidebarRows(controller.state)[controller.state.sidebarIndex];

    terminal.mockInput.pressKey("a");
    await terminal.waitFor(() => selectedSidebar()?.kind === "agent");
    expect(controller.state.screen).toBe("channel");
    terminal.mockInput.pressKey("c");
    await terminal.waitFor(() => selectedSidebar()?.key === "channel:general");
    expect(controller.state.focus).toBe("sidebar");

    terminal.mockInput.pressKey("t", { ctrl: true });
    await terminal.waitForFrame((frame) => frame.includes("Watch theme"));
    expect(terminal.renderer.currentFocusedRenderable?.id).not.toBe("watch-sidebar");

    terminal.mockInput.pressKey("t", { ctrl: true });
    await terminal.waitForFrame((frame) => !frame.includes("Watch theme"));
    controller.openThread(board.threadId);
    await controller.opened();
    terminal.resize(150, 36);
    const split = await terminal.waitForFrame((frame) => frame.includes("Thread"));

    expect(split.split("\n")[0]?.[93]).toBe("│");
    expect(root?.findDescendantById("watch-thread:scroll")).toBeInstanceOf(tui.ScrollBoxRenderable);
    expect(split).toContain("Message #general");
    expect(split).toContain("Reply as syn");

    const inactiveComposer = root?.findDescendantById("watch-thread-composer");

    expect(inactiveComposer?.height).toBe(1);
  } finally {
    controller.stop();
  }
});
