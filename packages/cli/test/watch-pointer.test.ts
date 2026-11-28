import { describe, expect, test } from "bun:test";

import { WatchController, type WatchWriter } from "../src/watch/controller";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

async function pointerFixture(overrides: Partial<WatchWriter> = {}) {
  const board = watchBoard();

  const controller = new WatchController(board.source, {
    now: () => WATCH_GALLERY_NOW,
    writer: { ...board.writer, ...overrides },
  });

  await controller.load();
  controller.resize(170);

  return { controller, board };
}

describe("Watch pointer intents", () => {
  test("the first click selects even the keyboard-selected item and the repeat opens it", async () => {
    const { controller, board } = await pointerFixture();
    const channel = controller.state.channel;

    if (channel === null) throw new Error("Fixture channel did not load");

    channel.selected = board.threadId;
    const click = { kind: "item-click", pane: "feed", key: `thread:${board.threadId}` } as const;

    expect(await controller.dispatch(click)).toBe("redraw");
    expect(controller.state.screen).toBe("channel");
    expect(controller.state.channel?.selected).toBe(board.threadId);
    await controller.dispatch({ kind: "pane-focus", pane: "sidebar" });
    await controller.dispatch(click);
    expect(controller.state.screen).toBe("channel");
    await controller.dispatch(click);
    await controller.opened();

    expect(controller.state.thread?.root.id).toBe(board.threadId);
    expect(controller.activeFocus()).toBe("feed");
    await controller.dispatch({ kind: "item-click", pane: "thread", key: "message:22" });

    expect(controller.state.threadIndex).toBe(4);
    expect(controller.activeFocus()).toBe("thread");
    expect(controller.copyText()).toBe(
      "#22 worker-1/reviewer\nReviewed the refill logic. `limits.test.ts` covers the boundary.",
    );
  });

  test("sidebar and Jump rows open immediately and a stale backdrop click does not go back", async () => {
    const { controller } = await pointerFixture();

    await controller.dispatch({ kind: "item-click", pane: "sidebar", key: "pings" });
    expect(controller.state.screen).toBe("pings");
    expect(controller.copyText()).toMatch(/^#24 worker-1\/reviewer\n@syn/);
    expect(await controller.dispatch({ kind: "overlay-dismiss" })).toBe("none");
    expect(controller.state.screen).toBe("pings");

    await controller.key("/");
    controller.updateInput("#4");
    await controller.dispatch({
      kind: "overlay-activate",
      action: { kind: "jump", key: "task:4" },
    });
    await controller.opened();

    expect(controller.state.jump).toBeNull();
    expect(controller.state.thread?.root.id).toBe(4);
  });

  test("wheel selects the nearest visible item without changing pane focus", async () => {
    const { controller } = await pointerFixture();

    controller.openThread(4);
    await controller.opened();
    expect(controller.activeFocus()).toBe("feed");
    expect(controller.state.threadIndex).toBe(1);

    expect(
      await controller.dispatch({
        kind: "pane-scroll",
        pane: "thread",
        visible: ["message:21", "message:22"],
        scroll: 8,
      }),
    ).toBe("redraw");
    expect(controller.state.threadIndex).toBe(3);
    expect(controller.activeFocus()).toBe("feed");

    const channel = controller.state.channel;

    if (channel === null) throw new Error("Fixture channel was lost");

    const selected = channel.selected;

    if (selected === null) throw new Error("Fixture did not land on a pending item");

    expect(
      await controller.dispatch({
        kind: "pane-scroll",
        pane: "feed",
        visible: [`thread:${selected}`],
        scroll: 6,
      }),
    ).toBe("none");
    expect(channel.selected).toBe(selected);
    expect(channel.scroll).toBe(6);
  });

  test("pointer take, reopen, reassign and delete require a keyboard confirmation", async () => {
    const board = watchBoard();
    const open = await board.source.tasks("open", null);
    const thread = await board.source.thread(4);
    const task = open.find(({ id }) => id === 5);

    if (task === undefined || thread.task === null) throw new Error("Fixture tasks were missing");

    const writes: string[] = [];

    const { controller } = await pointerFixture({
      take: async (id) => {
        writes.push(`take:${id}`);

        return task;
      },
      reopen: async (id) => {
        writes.push(`reopen:${id}`);

        return task;
      },
      assign: async (id, agent) => {
        writes.push(`assign:${id}:${agent}`);

        return task;
      },
      deleteMessage: async (id) => {
        writes.push(`delete:${id}`);

        return thread.root;
      },
    });

    await controller.dispatch({
      kind: "command",
      command: { kind: "task-action", action: "take" },
      pane: "feed",
      item: "thread:5",
    });
    expect(controller.state.confirmation?.action).toBe("take");
    expect(await controller.dispatch({ kind: "command", command: { kind: "open" } })).toBe("none");
    expect(await controller.key("y", true)).toBe("none");
    expect(writes).toEqual([]);
    await controller.key("y");

    controller.openThread(4);
    await controller.opened();
    await controller.dispatch({
      kind: "command",
      command: { kind: "task-action", action: "reopen" },
      pane: "thread",
    });
    expect(controller.state.confirmation?.action).toBe("reopen");
    expect(writes).toEqual(["take:5"]);
    await controller.key("y");

    await controller.dispatch({
      kind: "command",
      command: { kind: "task-action", action: "assign" },
      pane: "thread",
    });
    expect(controller.state.assign?.id).toBe(4);
    await controller.dispatch({
      kind: "overlay-activate",
      action: { kind: "assignee", name: "worker-2" },
    });
    expect(controller.state.confirmation?.assignee).toBe("worker-2");
    expect(writes).toEqual(["take:5", "reopen:4"]);
    await controller.key("y");

    await controller.dispatch({
      kind: "command",
      command: { kind: "delete-message" },
      pane: "thread",
      item: "message:4",
    });
    expect(controller.state.confirmation).toBeNull();
    await controller.dispatch({
      kind: "command",
      command: { kind: "delete-message" },
      pane: "thread",
      item: "message:22",
    });
    expect(controller.state.confirmation).toMatchObject({
      action: "delete",
      id: 22,
      label: "Delete message #22? y/n",
    });
    expect(writes).toEqual(["take:5", "reopen:4", "assign:4:worker-2"]);
    await controller.key("y");
    expect(writes).toEqual(["take:5", "reopen:4", "assign:4:worker-2", "delete:22"]);
  });

  test("pointer Return opens a body item, but cannot send or trigger a menu take", async () => {
    const { controller } = await pointerFixture();

    await controller.dispatch({
      kind: "command",
      command: { kind: "task-menu" },
      pane: "feed",
      item: "thread:5",
    });
    expect(controller.state.action?.kind).toBe("menu");
    expect(await controller.dispatch({ kind: "command", command: { kind: "open" } })).toBe("none");
    expect(
      await controller.dispatch({
        kind: "overlay-activate",
        action: { kind: "task", action: "take", id: 4 },
      }),
    ).toBe("none");
    expect(controller.state.action?.kind).toBe("menu");
    await controller.dispatch({
      kind: "overlay-activate",
      action: { kind: "task", action: "take", id: 5 },
    });
    expect(controller.state.confirmation?.action).toBe("take");
    await controller.key("n");

    await controller.key("/");
    controller.updateInput("#5");
    await controller.dispatch({
      kind: "command",
      command: { kind: "task-action", action: "take" },
      item: "task:5",
    });
    expect(controller.state.confirmation).toMatchObject({ action: "take", id: 5 });
    await controller.key("n");

    await controller.dispatch({
      kind: "command",
      command: { kind: "reply" },
      pane: "feed",
      item: "thread:5",
    });
    controller.updateInput("A safe unsent draft");
    expect(await controller.dispatch({ kind: "command", command: { kind: "open" } })).toBe("none");
    expect(controller.state.action?.kind).toBe("input");
    expect(controller.state.drafts.get("reply:#5")).toBe("A safe unsent draft");
    await controller.dispatch({ kind: "overlay-dismiss" });

    await controller.dispatch({
      kind: "command",
      command: { kind: "open" },
      pane: "feed",
      item: "thread:5",
    });
    await controller.opened();
    expect(controller.state.thread?.root.id).toBe(5);
  });
});
