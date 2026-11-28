import { expect, test } from "bun:test";

import { MAX_BODY_BYTES, type BoardEvent, type Task } from "@beachside-internal/beachbar-protocol";

import { WatchController } from "../src/watch/controller";
import { assignableAgents, draftKey, ownerActions } from "../src/watch/management";
import { activityFrom } from "../src/watch/model";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

test("Watch takes only eligible tasks and matches an owner sub-agent to its base", async () => {
  const board = watchBoard();
  const original = (await board.source.tasks("open", null)).find(({ id }) => id === 5);

  if (original === undefined) throw new Error("Fixture open task missing");

  for (const assignee of ["worker-2", "syn"]) {
    const me = { ...(await board.source.status()).me, name: "syn/reviewer" };
    const task = { ...original, assignee };
    const takes: (number | null)[] = [];

    const controller = new WatchController(
      {
        ...board.source,
        status: async () => ({ ...(await board.source.status()), me }),
        tasks: async (state, channel) =>
          (await board.source.tasks(state, channel)).map((entry) =>
            entry.id === 5 ? task : entry,
          ),
      },
      {
        now: () => WATCH_GALLERY_NOW,
        writer: {
          ...board.writer,
          take: async (id) => {
            takes.push(id);

            return task;
          },
        },
      },
    );

    await controller.load();
    await controller.key("T");
    await controller.dispatch({ kind: "item-click", pane: "feed", key: "task:5" });
    await controller.key("t");
    expect(takes).toEqual(assignee === "syn" ? [5] : []);
    const status = { ...(await board.source.status()), me };
    const stale: Task = { ...task, state: "taken", holder: "worker-3", stale: true };

    expect(ownerActions(stale, status).includes("take")).toBe(assignee === "syn");
  }
});

test("Watch assignment orders writable identities with the viewer first", async () => {
  const board = watchBoard();
  const agents = await board.source.agents();
  const observer = { ...agents[0]!, name: "watcher", role: "observer" } as const;
  const names = assignableAgents([...agents, observer], "worker-quiet").map(({ name }) => name);

  expect(names[0]).toBe("worker-quiet");
  expect(names).not.toContain("watcher");
  expect(names.indexOf("worker-2")).toBeLessThan(names.indexOf("worker-3"));
});

test("Watch shares one message and task draft and validates before writing", async () => {
  const board = watchBoard();
  const thread = await board.source.thread(5);
  const sends: string[] = [];

  const controller = new WatchController(board.source, {
    now: () => WATCH_GALLERY_NOW,
    writer: {
      ...board.writer,
      addTask: async (_channel, body) => {
        sends.push(body);

        return { message: { ...thread.root, body }, task: thread.task, warnings: [] };
      },
    },
  });

  await controller.load();
  await controller.key("n");
  expect(await controller.submit("   ")).toBe("redraw");
  expect(controller.state.actionError).toBe("Enter some text to continue");
  expect(await controller.submit("é".repeat(MAX_BODY_BYTES / 2 + 1))).toBe("redraw");
  expect(controller.state.actionError).toContain("2 UTF-8 bytes over");
  expect(sends).toEqual([]);

  controller.updateInput("Keep the draft\nand its newline");
  await controller.key("tab");
  const panel = controller.state.action;

  if (panel?.kind !== "input") throw new Error("Task composer missing");

  expect(panel.form.action).toBe("new");
  const draft = controller.state.drafts.get(draftKey(panel.form));

  expect(draft).toBe("Keep the draft\nand its newline");
  await controller.submit(draft ?? "");
  expect(sends).toEqual(["Keep the draft\nand its newline"]);
  expect(controller.state.drafts.has(draftKey(panel.form))).toBe(false);
});

test("Watch adds refused takes to activity without refreshing board or completed tasks", async () => {
  const board = watchBoard();
  const reads: string[] = [];

  const controller = new WatchController(
    {
      ...board.source,
      tasks: async (state, channel) => {
        reads.push(state);

        return board.source.tasks(state, channel);
      },
    },
    { now: () => WATCH_GALLERY_NOW, debounceMs: 1 },
  );

  await controller.load();
  await controller.key("T");

  const { task } = await board.source.thread(4);

  const refusal: BoardEvent = {
    seq: 300,
    ts: WATCH_GALLERY_NOW,
    type: "task.take_refused",
    actor: "worker-2",
    channel: "general",
    reason: "all",
    detail: "worker-1",
    task,
    message: null,
  };

  const before = [...reads];

  expect(before).toContain("done");
  await controller.events([refusal]);
  expect(reads).toEqual(before);
  expect(controller.state.activity[0]?.text).toBe("worker-2 tried #4 → held by worker-1");
  await controller.events([{ ...refusal, seq: 301, type: "message.posted" }]);
  expect(reads.slice(before.length)).toEqual(["open", "taken"]);
});

test("Watch guard activity names the operation without showing scores", () => {
  const entry = activityFrom({
    seq: 1,
    ts: WATCH_GALLERY_NOW,
    type: "guard.blocked",
    actor: "worker-2",
    channel: "dm:syn:worker-2",
    reason: "guard",
    detail: JSON.stringify({
      op: "dm",
      mode: "enforce",
      findings: [{ check: "secret", score: 0.95, source: "test" }],
      model: null,
      error: null,
    }),
    task: null,
    message: null,
  });

  expect(entry.text).toBe("guard blocked a direct message by worker-2 · secret · nothing stored");
});
