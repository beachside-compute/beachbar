import { expect, test } from "bun:test";
import * as tui from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";

import { mount } from "../src/watch/app";
import { WatchController } from "../src/watch/controller";
import { loadTheme } from "../src/watch/theme";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

async function watch(width: number, height: number) {
  const board = watchBoard();
  const terminal = await createTestRenderer({ width, height, kittyKeyboard: true });

  const controller = new WatchController(board.source, {
    now: () => WATCH_GALLERY_NOW,
    writer: board.writer,
    debounceMs: 0,
  });

  await controller.load();
  controller.connection("live");
  await controller.events(board.events);
  mount(tui, terminal.renderer, controller, loadTheme("ocean", {}), null, () => {});
  await terminal.renderOnce();

  return {
    terminal,
    controller,
    node: (id: string) => {
      const renderable = terminal.renderer.root.findDescendantById(id);

      if (renderable === undefined) throw new Error(`Missing native Watch node ${id}`);

      return renderable;
    },
    [Symbol.asyncDispose]: async () => {
      controller.stop();
      await terminal[Symbol.asyncDispose]();
    },
  };
}

test("wide thread keeps the inactive feed dock at one row and aligns both docks", async () => {
  await using screen = await watch(170, 45);
  const { controller, terminal, node } = screen;

  controller.openThread(4);
  await terminal.waitForFrame((frame) => frame.includes("Reply as syn"));
  terminal.mockInput.pressTab();
  const feed = node("watch-main-composer");
  const thread = node("watch-thread-composer");
  const frame = await terminal.waitForFrame(() => feed.height === 1 && thread.height === 3);
  const rows = frame.split("\n");

  expect(feed.height).toBe(1);
  expect(thread.height).toBe(3);
  expect(feed.y + feed.height).toBe(thread.y + thread.height);
  expect(rows[feed.y - 1]?.slice(feed.x, feed.x + feed.width).trim()).toBe("");
  expect(rows[thread.y - 1]?.slice(thread.x)).toContain("as owner:");
  expect(rows[thread.y]?.slice(thread.x).startsWith("╭")).toBe(true);
  expect(rows[thread.y + 2]?.slice(thread.x).startsWith("╰")).toBe(true);
});

test("composer growth leaves the full selected feed card visible", async () => {
  await using screen = await watch(46, 17);
  const { controller, terminal, node } = screen;

  await controller.dispatch({ kind: "item-click", pane: "feed", key: "thread:4" });
  terminal.mockInput.pressKey("n");
  await terminal.waitForFrame((frame) => frame.includes("Write a message"));

  const item = node("watch-main:item:thread:4");
  const scroller = node("watch-main:scroll");

  if (!(scroller instanceof tui.ScrollBoxRenderable)) throw new Error("Missing native scroll box");

  const viewport = scroller.viewport;

  expect(item.screenY).toBeGreaterThanOrEqual(viewport.screenY);
  expect(item.screenY + item.height).toBeLessThanOrEqual(viewport.screenY + viewport.height);
});

test("thread puts the historic root on its own day and combines the first reply's day and count", async () => {
  await using screen = await watch(46, 36);
  const { controller, terminal } = screen;

  controller.openThread(4);
  const frame = await terminal.waitForFrame((text) => text.includes("4 replies · Today"));

  expect(frame).toMatch(/─ Yesterday ─+ *\n.*lead +Yesterday 4:24 PM/);
  expect(frame).toMatch(/─ 4 replies · Today ─+ *\n.*worker-1 +2:20 PM/);
  expect(frame).toContain("done when  bun test checkout passes.");
});

test("narrow feed wraps long event text without losing the tail and condenses deletions", async () => {
  await using screen = await watch(46, 36);
  const frame = screen.terminal.captureCharFrame();

  expect(frame).toMatch(/worker-2 tried #4 → held by\s+worker-1/);
  expect(frame).toMatch(/guard blocked a post by worker-2 ·\s+secret · nothing stored/);
  expect(frame).toContain("worker-1 deleted a message");
  expect(frame).not.toContain("(deleted)");
});

test("a narrow theme picker covers the full result row and keeps the selected theme visible", async () => {
  await using screen = await watch(46, 36);
  const { terminal, node } = screen;

  terminal.mockInput.pressKey("t", { ctrl: true });
  const frame = await terminal.waitForFrame((text) => text.includes("Watch theme"));
  const panel = node("watch-overlay-panel");
  const row = node("watch-overlay-row:theme:ocean");
  const text = frame.split("\n")[row.y];

  expect(panel.width).toBe(46);
  expect(panel.x).toBe(0);
  expect(text).toStartWith("│");
  expect(text).toContain("ocean  ✓");
  expect(text).toEndWith("│");
});
