import { expect, test } from "bun:test";
import { type Message, directChannel } from "@beachside-internal/beachbar-protocol";

import { WatchController } from "../src/watch/controller";
import {
  JumpPalette,
  jumpGroupIndex,
  messageResults,
  parseJumpQuery,
  replaceJumpResults,
} from "../src/watch/jump";
import { type ChannelView, type Jump, initialState } from "../src/watch/model";
import { WATCH_GALLERY_NOW as NOW, watchBoard } from "./fixtures/watch-board";

async function boardState() {
  const { source } = watchBoard();

  const [status, tasks, agents, channels, threads] = await Promise.all([
    source.status(),
    source.tasks("all", null),
    source.agents(),
    source.channels(),
    source.threads("general", 50),
  ]);

  const state = initialState(false);

  const snapshot = {
    status,
    tasks,
    agents,
    channels,
    pending: [],
    more: false,
    tasksCapped: false,
  };

  const cached: ChannelView = {
    name: "general",
    threads,
    error: null,
    selected: null,
    newCount: 0,
    scroll: 0,
  };

  state.snapshot = snapshot;

  const palette = new JumpPalette();

  return {
    source,
    state,
    snapshot,
    palette,
    results: (query: string) => palette.results(parseJumpQuery(query), state, [cached], NOW),
  };
}

test("Jump query parser preserves remote search case and keeps prefixes local", () => {
  expect(parseJumpQuery("    ")).toEqual({ kind: "empty" });
  expect(parseJumpQuery("  #0004  ")).toEqual({ kind: "id", id: 4 });
  expect(parseJumpQuery("  #Rate-LIMITS  ")).toEqual({ kind: "channel", term: "rate-limits" });
  expect(parseJumpQuery("  @Worker-1  ")).toEqual({ kind: "agent", term: "worker-1" });
  expect(parseJumpQuery(" Ab ")).toEqual({ kind: "words", term: "ab", search: null });
  expect(parseJumpQuery(" Rate LIMIT ")).toEqual({
    kind: "words",
    term: "rate limit",
    search: "Rate LIMIT",
  });
});

test("Jump exact IDs prefer the open thread over snapshot and cached tasks", async () => {
  const { source, state, snapshot, results } = await boardState();
  const task = snapshot.tasks.find(({ id }) => id === 4);

  if (task === undefined) throw new Error("Expected task #4");

  task.brief = "Snapshot version";
  state.subjects.set(26, "Known message subject");

  expect(results("#4").map(({ label }) => label)).toEqual(["#4 Snapshot version"]);
  expect(results("#26").map(({ label }) => label)).toEqual(["#26 Known message subject"]);
  expect(results("#0")).toEqual([]);
  expect(results("#9007199254740992")).toEqual([]);

  const thread = await source.thread(4);

  state.thread = { ...thread, task: { ...task, brief: "Open thread version" } };

  expect(results("#4").map(({ label }) => label)).toEqual(["#4 Open thread version"]);
});

test("Jump ranks stale and unassigned tasks before other open tasks and preserves group order", async () => {
  const { snapshot, results } = await boardState();

  for (const task of snapshot.tasks) task.brief = "rollout";

  expect(results("rollout").map(({ key }) => key)).toEqual([
    "task:8",
    "task:5",
    "task:6",
    "task:12",
    "task:10",
  ]);
  expect(
    results("")
      .map(({ group }) => group)
      .filter((group, index, groups) => group !== groups[index - 1]),
  ).toEqual(["Needs you", "Channels", "Direct", "Agents"]);
  expect(results("@worker-1").map(({ key }) => key)).toEqual([
    "agent:worker-1/reviewer",
    "agent:worker-1",
  ]);
});

test("Jump recent places deduplicate, hide completed tasks and drop inaccessible destinations", async () => {
  const { palette, snapshot, results } = await boardState();
  const task = snapshot.tasks.find(({ id }) => id === 4);
  const direct = directChannel("syn", "worker-2");

  if (task === undefined) throw new Error("Expected task #4");

  palette.remember({ kind: "channel", name: "general" }, "#general", "general");
  palette.remember({ kind: "thread", id: 4, task }, "Stale task label", "general");
  palette.remember({ kind: "agent", name: "worker-2" }, "worker-2", null);
  palette.remember({ kind: "channel", name: direct }, "worker-2", direct);
  palette.remember({ kind: "channel", name: "rate-limits" }, "#rate-limits", "rate-limits");
  palette.remember({ kind: "channel", name: "general" }, "#general", "general");
  palette.remember({ kind: "thread", id: 26 }, "Recent message", "general");

  const recent = () => results("").filter(({ group }) => group === "Recent");

  expect(recent().map(({ key }) => key)).toEqual([
    "recent:thread:26",
    "recent:channel:general",
    "recent:channel:rate-limits",
    `recent:channel:${direct}`,
    "recent:agent:worker-2",
  ]);

  palette.remember({ kind: "thread", id: 4, task }, "Old label", "general");
  task.brief = "Updated label";
  expect(recent()[0]?.label).toBe("#4 Updated label");

  task.state = "done";
  snapshot.channels = snapshot.channels.filter(({ name }) => name !== direct);

  expect(recent().map(({ key }) => key)).toEqual([
    "recent:thread:26",
    "recent:channel:general",
    "recent:channel:rate-limits",
  ]);
});

test("Jump message mapping and keyboard group movement preserve a selected result by key", async () => {
  const { source, results } = await boardState();
  const { replies } = await source.thread(4);
  const messages = messageResults(replies, "syn");
  const reviewer = messages.find(({ key }) => key === "message:22");
  const local = results("");

  expect(reviewer?.label).toContain("reviewer via worker-1 #general");
  expect(reviewer?.label).toContain("limits.test.ts");
  expect(reviewer?.label).not.toContain("`");
  expect(reviewer?.target).toEqual({ kind: "thread", id: 4 });

  const jump: Jump = { query: "", results: local, index: 1, resultsFocused: true };

  expect(local[jumpGroupIndex(jump, false)]?.group).toBe("Channels");
  expect(local[jumpGroupIndex(jump, true)]?.group).toBe("Agents");

  const selected = local[jump.index]?.key;

  replaceJumpResults(jump, [...messages, ...local]);
  expect(jump.results[jump.index]?.key).toBe(selected);
  replaceJumpResults(jump, messages);
  expect(jump.index).toBe(0);
});

test("a closed Jump cannot populate the next palette with a stale search response", async () => {
  const { source } = watchBoard();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Message[]>();
  const { replies } = await source.thread(4);

  const controller = new WatchController(
    {
      ...source,
      search: () => {
        started.resolve();

        return response.promise;
      },
    },
    { now: () => NOW },
  );

  try {
    await controller.load();
    await controller.key("/");
    controller.updateInput("limiter");
    await started.promise;
    await controller.key("escape");
    await controller.key("/");
    controller.updateInput("#general");

    response.resolve(replies);
    await response.promise;

    expect(controller.state.jump?.query).toBe("#general");
    expect(controller.state.jump?.results.map(({ key }) => key)).toEqual(["channel:general"]);
  } finally {
    controller.stop();
  }
});
