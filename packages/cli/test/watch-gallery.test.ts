import { expect, test } from "bun:test";
import { join } from "node:path";

import { mount } from "../src/watch/app";
import { WatchController } from "../src/watch/controller";
import { loadTheme } from "../src/watch/theme";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

test("the committed Watch gallery matches the real renderer", async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "watch-gallery.ts")], {
    env: { ...process.env, TZ: "UTC" },
    stdout: "ignore",
    stderr: "pipe",
    timeout: 30_000,
  });

  const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);

  if (exit !== 0) throw new Error(error.trim() || `The Watch gallery exited with code ${exit}`);
}, 35_000);

test("a focused gallery composer keeps its draft through both width breakpoints", async () => {
  const tui = await import("@opentui/core");
  const { createTestRenderer } = await import("@opentui/core/testing");
  await using terminal = await createTestRenderer({ width: 46, height: 36, kittyKeyboard: true });

  const board = watchBoard();

  const controller = new WatchController(board.source, {
    writer: board.writer,
    now: () => WATCH_GALLERY_NOW,
  });

  await controller.load();
  controller.connection("live");
  mount(tui, terminal.renderer, controller, loadTheme("ocean", {}), null, () => {});

  terminal.mockInput.pressKey("n");
  await terminal.waitForFrame((frame) => frame.includes("Write a message"));
  const draft = "Keep the pending test cases.";
  await terminal.mockInput.typeText(draft);

  for (const [width, height] of [
    [100, 40],
    [170, 45],
    [46, 36],
  ] as const) {
    terminal.resize(width, height);
    await terminal.renderOnce();
    expect(terminal.captureCharFrame()).toContain(draft);
    expect(controller.state.action?.kind).toBe("input");
    expect(controller.state.focus).toBe("feed");
  }
});
