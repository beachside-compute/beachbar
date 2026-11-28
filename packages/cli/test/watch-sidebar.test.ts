import { expect, test } from "bun:test";
import { directChannel } from "@beachside-internal/beachbar-protocol";
import { WatchController } from "../src/watch/controller";
import type { PaneContent } from "../src/watch/content";
import { seedActivity, sidebarRows } from "../src/watch/model";
import { sidebarContent } from "../src/watch/ui/presentation";
import { WATCH_GALLERY_NOW as NOW, watchBoard } from "./fixtures/watch-board";

async function preview() {
  const board = watchBoard();
  const controller = new WatchController(board.source, { now: () => NOW, writer: board.writer });

  try {
    await controller.load();

    const { state } = controller;
    const snapshot = state.snapshot;

    if (snapshot === null) throw new Error("Expected a board snapshot");

    return { state, snapshot, source: board.source };
  } finally {
    controller.stop();
  }
}

function row(content: PaneContent, key: string) {
  const index = content.anchors.get(key);

  if (index === undefined) throw new Error(`Missing sidebar row ${key}`);

  return content.lines[index]!;
}

test("Sidebar counts tasks needing the viewer and gives only genuine pending events a channel count", async () => {
  const { state, snapshot } = await preview();
  const open = snapshot.tasks.find(({ id }) => id === 5);
  const direct = directChannel("syn", "worker-2");

  if (open === undefined) throw new Error("Expected an open task");

  snapshot.status.openTasks = 99;
  snapshot.tasks.push({ ...open, id: 42, assignee: "syn" });

  const sidebar = sidebarContent(state, NOW, 34);

  expect(row(sidebar, "tasks").spans).toContainEqual({ text: " 3 ", role: "badge" });
  expect(row(sidebar, `channel:${direct}`).spans).toContainEqual({
    text: " 1 ",
    role: "muted",
  });
  expect(row(sidebar, "channel:general").spans.some(({ role }) => role === "badge")).toBe(true);

  snapshot.pending = [];

  const staleOnly = sidebarContent(state, NOW, 34);

  expect(row(staleOnly, "pings").spans).toContainEqual({ text: " 1 ", role: "badge" });
  expect(row(staleOnly, "channel:general").spans.some(({ role }) => role === "badge")).toBe(false);

  snapshot.tasks = [];

  expect(
    row(sidebarContent(state, NOW, 34), "tasks").spans.some(({ role }) => role === "badge"),
  ).toBe(false);
});

test("Sidebar keeps viewer last and shows presence and takeover age independently", async () => {
  const { state, snapshot } = await preview();
  const holder = snapshot.agents.find(({ name }) => name === "worker-1");

  if (holder === undefined) throw new Error("Expected a holding worker");

  holder.holding.push(42);

  const sidebar = sidebarContent(state, NOW, 36);
  const keys = [...sidebar.anchors.keys()];
  const worker = row(sidebar, "agent:worker-1").spans;

  expect(keys.at(-1)).toBe("agent:syn");
  expect(keys[keys.indexOf("agent:worker-1") + 1]).toBe("agent:worker-1/reviewer");
  expect(row(sidebar, "agent:lead").spans).toContainEqual({ text: "●", role: "positive" });
  expect(worker).toContainEqual({ text: "◐", role: "warn" });
  expect(worker).toContainEqual({ text: "#4", role: "accent" });
  expect(worker).toContainEqual({ text: " 2m", role: "muted" });
  expect(worker.some(({ text }) => text === "#42")).toBe(false);
  expect(row(sidebar, "agent:worker-quiet").spans).toContainEqual({ text: " 13m", role: "warn" });
  expect(row(sidebar, "agent:worker-3").spans).toContainEqual({ text: "○", role: "muted" });
  expect(row(sidebar, "agent:worker-3").spans).toContainEqual({ text: " 31m", role: "warn" });
  expect(row(sidebar, "agent:syn").spans).toContainEqual({ text: "OWNER", role: "chip" });
  expect(row(sidebar, "agent:syn").spans).toContainEqual({ text: " (you)", role: "muted" });
});

test("Sidebar distinguishes the current destination from keyboard focus and omits the narrow header", async () => {
  const { state } = await preview();

  state.screen = "thread";
  state.threadFrom = "pings";

  const sidebar = sidebarContent(state, NOW, 34);

  expect(row(sidebar, "pings")).toMatchObject({ selected: false, bar: "muted" });
  expect(row(sidebar, "channel:general").bar).toBeUndefined();

  state.screen = "sidebar";
  state.sidebarPlace = "pings";
  state.focus = "sidebar";
  state.sidebarIndex = [...sidebar.anchors.keys()].indexOf("tasks");

  const narrow = sidebarContent(state, NOW, 46, undefined, true);

  expect(narrow.header).toEqual([]);
  expect(row(narrow, "pings")).toMatchObject({ selected: false, bar: "muted" });
  expect(row(narrow, "tasks")).toMatchObject({ selected: true, bar: "accent" });
});

test("Sidebar puts general first and orders DMs by the latest reply", async () => {
  const { state, snapshot, source } = await preview();
  const [example] = await source.threads("general", 1);
  const unreadDirect = directChannel("syn", "worker-2");
  const newestDirect = directChannel("syn", "worker-1");

  if (example === undefined) throw new Error("Expected a recent thread");

  snapshot.channels.push(
    { name: "alpha", visibility: "open", members: [], createdBy: "syn" },
    { name: newestDirect, visibility: "private", members: ["syn", "worker-1"], createdBy: "syn" },
  );
  state.activity = seedActivity([
    {
      ...example,
      root: { ...example.root, channel: newestDirect, createdAt: NOW - 300_000 },
      lastAt: NOW,
    },
    {
      ...example,
      root: { ...example.root, channel: unreadDirect, createdAt: NOW - 120_000 },
      lastAt: NOW - 60_000,
    },
  ]);

  expect(
    sidebarRows(state)
      .filter(({ kind }) => kind === "channel" || kind === "direct")
      .map(({ key }) => key),
  ).toEqual([
    "channel:general",
    "channel:alpha",
    "channel:rate-limits",
    `channel:${newestDirect}`,
    `channel:${unreadDirect}`,
  ]);
});
