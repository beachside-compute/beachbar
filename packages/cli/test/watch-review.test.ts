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
  const placeholder = rows[feed.y]?.slice(feed.x, feed.x + feed.width);

  expect(feed.height).toBe(1);
  expect(thread.height).toBe(3);
  expect(feed.y + feed.height).toBe(thread.y + thread.height);
  expect(rows[feed.y - 1]?.slice(feed.x, feed.x + feed.width).trim()).toBe("");
  expect(placeholder).toStartWith(" Message #general");
  expect(placeholder?.trimEnd()).toEndWith("⇥ post as task");
  expect(placeholder).not.toContain("│");
  expect(rows[thread.y - 1]?.slice(thread.x)).toContain("as owner:");
  expect(rows[thread.y]?.slice(thread.x).startsWith("╭")).toBe(true);
  expect(rows[thread.y + 2]?.slice(thread.x).startsWith("╰")).toBe(true);
  expect(frame.trimEnd().split("\n").at(-1)).toMatch(/^ ● live syn on fix-auth .*tab focus/);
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

  expect(frame).toMatch(/─ Yesterday ─+ *\n lead  4:24 PM/);
  expect(frame.match(/Yesterday/g)).toHaveLength(1);
  expect(frame).toMatch(/─ 4 replies · Today ─+ *\n.*worker-1 +2:20 PM/);
  expect(frame).toContain("syn OWNER  2:24 PM");
  expect(frame).toContain("worker-2  2:27 PM");
  expect(frame).toContain("done when  bun test checkout passes.");
});

test("narrow feed wraps long event text without losing the tail and condenses deletions", async () => {
  await using screen = await watch(46, 36);
  const frame = screen.terminal.captureCharFrame();

  expect(frame).toContain(" · 2:20 PM  worker-1 took #4");
  expect(frame).toMatch(/^ · 2:21 PM  worker-2 tried #4 → held by *\n {12}worker-1/m);
  expect(frame).toMatch(
    /^ ! 2:22 PM  guard blocked a post by worker-2 *\n {12}· secret · nothing stored/m,
  );
  expect(frame).toContain("lead  Yesterday 4:24 PM");
  expect(frame).toContain("worker-1 deleted a message");
  expect(frame).not.toContain("(deleted)");
});

test.each(["rate", "Approved"])(
  "narrow Jump shows an end ellipsis for a long %s result",
  async (query) => {
    await using screen = await watch(46, 36);
    const { controller, terminal, node } = screen;
    const redraw = controller.onChange;
    const searched = Promise.withResolvers<void>();

    const timeout = setTimeout(
      () => searched.reject(new Error("Jump search did not finish")),
      2_000,
    );

    controller.onChange = () => {
      redraw();

      if (controller.state.jump?.results.some(({ key }) => key === "message:21"))
        searched.resolve();
    };

    try {
      terminal.mockInput.pressKey("/");
      await terminal.waitForFrame((text) => text.includes("Jump to"));
      await terminal.mockInput.typeText(query);
      await searched.promise;
    } finally {
      clearTimeout(timeout);
      controller.onChange = redraw;
    }

    const frame = await terminal.waitForFrame((text) =>
      text.includes("worker-2 #general · Approved"),
    );

    const row = node("watch-overlay-row:message:21");

    expect(frame.split("\n")[row.y]).toMatch(/worker-2 #general · Approved.*… +│$/);

    if (query === "Approved") {
      const highlight = terminal
        .captureSpans()
        .lines[row.y]?.spans.find(({ text }) => text === query);

      expect((highlight?.attributes ?? 0) & tui.TextAttributes.UNDERLINE).toBe(
        tui.TextAttributes.UNDERLINE,
      );
    }
  },
);

test("the narrow stale task keeps its holder and puts take over alongside its age", async () => {
  await using screen = await watch(46, 36);
  const { terminal } = screen;

  terminal.mockInput.pressKey("t", { shift: true });
  const frame = await terminal.waitForFrame((text) => text.includes("state=stale"));

  const header = frame.split("\n").find((row) => row.includes("state=stale"));

  expect(header).toContain("holder=worker-3");
  expect(header).not.toContain("t take over");
  expect(frame).toMatch(/▌stale 31m +t take over/);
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

test("the narrow footer keeps screen actions ahead of lower-priority hints", async () => {
  await using screen = await watch(46, 36);
  const { controller, terminal } = screen;
  const footer = (frame: string) => frame.trimEnd().split("\n").at(-1) ?? "";

  controller.openThread(4);
  const thread = await terminal.waitForFrame((frame) => footer(frame).includes("esc back"));

  expect(footer(thread)).toBe(" ● live syn  r reply  esc back  h menu  ? help");

  terminal.mockInput.pressKey("d");

  const confirmation = await terminal.waitForFrame((frame) =>
    footer(frame).includes("Delete message"),
  );

  expect(footer(confirmation)).toMatch(/^ ● live syn {2,}Delete message #\d+\? y\/n$/);

  terminal.mockInput.pressKey("n");
  await terminal.waitForFrame((frame) => footer(frame).includes("esc back"));
  terminal.mockInput.pressKey("p");
  const pings = await terminal.waitForFrame((frame) => footer(frame).includes("x dismiss"));

  expect(footer(pings)).toMatch(/^ ● live syn {2,}.*x dismiss  h menu  \? help$/);

  terminal.mockInput.pressKey("t", { shift: true });
  const active = await terminal.waitForFrame((frame) => footer(frame).includes("t take over"));

  expect(footer(active)).toMatch(/^ ● live syn {2,}.*t take over  h menu  \? help$/);

  terminal.mockInput.pressKey("2");
  const done = await terminal.waitForFrame((frame) => footer(frame).includes("o reopen"));

  expect(footer(done)).toMatch(/^ ● live syn {2,}.*o reopen  h menu  \? help$/);
});
