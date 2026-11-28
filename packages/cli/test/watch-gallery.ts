import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { baseOf, isDirectChannel } from "@beachside-internal/beachbar-protocol";
import * as tui from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { mount } from "../src/watch/app";
import { WatchController } from "../src/watch/controller";
import { TASK_FILTERS, type WatchState } from "../src/watch/model";
import { loadTheme } from "../src/watch/theme";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";
import { galleryFrame } from "./watch-gallery-format";

interface GalleryContext {
  controller: WatchController;
  board: ReturnType<typeof watchBoard>;
  terminal: TestRendererSetup;
  width: number;
}

interface Scene {
  name: string;
  narrow?: boolean;
  worker?: boolean;
  doneOnly?: boolean;
  show?: (context: GalleryContext) => Promise<void>;
}

const dimensions = [
  [46, 36],
  [100, 40],
  [170, 45],
] as const;

const theme = loadTheme("ocean", {});
const directory = join(import.meta.dir, "gallery");

async function screen(
  { controller, terminal }: GalleryContext,
  input: string,
  name: WatchState["screen"],
): Promise<void> {
  terminal.mockInput.pressKey(input);
  await terminal.waitFor(() => controller.state.screen === name);
}

async function jump({ controller, terminal }: GalleryContext, query = ""): Promise<void> {
  terminal.mockInput.pressKey("/");
  await terminal.waitForFrame((frame) => frame.includes("Jump to"));

  if (query !== "") {
    await terminal.mockInput.typeText(query);
    await terminal.waitFor(() => controller.state.jump?.query === query);
  }
}

async function openJumpResult(context: GalleryContext, query: string, key: string): Promise<void> {
  const { controller, terminal } = context;
  await jump(context, query);
  const index = controller.state.jump?.results.findIndex((item) => item.key === key) ?? -1;

  if (index < 0) throw new Error(`The gallery Jump query did not find ${key}`);

  for (let step = 0; step < index; step += 1) {
    terminal.mockInput.pressArrow("down");
    await terminal.waitFor(() => controller.state.jump?.index === step + 1);
  }

  terminal.mockInput.pressEnter();
  await terminal.waitFor(() => controller.state.jump === null);
}

async function thread(context: GalleryContext): Promise<void> {
  const { controller, board, terminal, width } = context;

  await openJumpResult(context, `#${board.threadId}`, `task:${board.threadId}`);
  await terminal.waitFor(() => controller.state.thread?.root.id === board.threadId);

  if (width >= 150) {
    terminal.mockInput.pressTab();
    await terminal.waitFor(() => controller.state.focus === "thread");
  }
}

async function query(context: GalleryContext): Promise<void> {
  const { controller, terminal, board } = context;
  const changed = Promise.withResolvers<void>();
  const redraw = controller.onChange;

  const timeout = setTimeout(
    () => changed.reject(new Error("The gallery Jump search did not finish")),
    2_000,
  );

  controller.onChange = () => {
    redraw();

    if (controller.state.jump?.results.some((item) => item.group === "Messages")) changed.resolve();
  };

  try {
    await jump(context, board.jumpQuery);
    await changed.promise;
    await terminal.waitForFrame((frame) => frame.includes("Messages"));
  } finally {
    clearTimeout(timeout);
    controller.onChange = redraw;
  }
}

async function tasks(
  context: GalleryContext,
  filter: (typeof TASK_FILTERS)[number],
): Promise<void> {
  await screen(context, "T", "tasks");
  await context.terminal.waitFor(
    () => context.controller.state.snapshot?.tasks.some((task) => task.state === "done") === true,
  );
  context.terminal.mockInput.pressKey(String(TASK_FILTERS.indexOf(filter) + 1));
  await context.terminal.waitFor(() => context.controller.state.taskFilter === filter);
}

const scenes: Scene[] = [
  { name: "feed" },
  {
    name: "direct",
    show: async (context) => {
      const { controller, board, terminal } = context;
      const channel = (await board.source.channels()).find(({ name }) => isDirectChannel(name));

      if (channel === undefined) throw new Error("The gallery fixture has no direct channel");

      await openJumpResult(context, `#${channel.name}`, `channel:${channel.name}`);
      await terminal.waitFor(
        () =>
          controller.state.channel?.name === channel.name &&
          controller.state.channel.threads !== null,
      );
    },
  },
  { name: "thread", show: thread },
  { name: "pings", show: (context) => screen(context, "p", "pings") },
  ...TASK_FILTERS.map((filter) => ({
    name: `tasks-${filter}`,
    show: (context: GalleryContext) => tasks(context, filter),
  })),
  {
    name: "tasks-active-done-only",
    doneOnly: true,
    show: (context) => tasks(context, TASK_FILTERS[0]),
  },
  {
    name: "agent",
    show: async (context) => {
      const { controller, board, terminal } = context;
      const agent = baseOf(board.agentName);

      await openJumpResult(context, `@${agent}`, `agent:${agent}`);
      await terminal.waitFor(() => controller.state.agent?.loading === false);
    },
  },
  { name: "sidebar", narrow: true, show: (context) => screen(context, "h", "sidebar") },
  { name: "jump-empty", show: (context) => jump(context) },
  { name: "jump-query", show: query },
  {
    name: "help",
    show: async ({ controller, terminal }) => {
      terminal.mockInput.pressKey("?");
      await terminal.waitFor(() => controller.state.helpScroll !== null);
    },
  },
  {
    name: "composer",
    show: async ({ controller, terminal }) => {
      terminal.mockInput.pressKey("n");
      await terminal.waitFor(() => controller.state.action?.kind === "input");
      await terminal.waitForFrame((frame) => frame.includes("Write a message"));
      await terminal.mockInput.typeText("Add a regression test for burst limits.");
    },
  },
  {
    name: "confirmation",
    show: async (context) => {
      await thread(context);
      const { terminal, controller } = context;

      if (controller.state.threadIndex === 0) {
        terminal.mockInput.pressArrow("down");
        await terminal.waitFor(() => controller.state.threadIndex > 0);
      }

      terminal.mockInput.pressKey("d");
      await terminal.waitFor(() => controller.state.confirmation?.action === "delete");
    },
  },
  {
    name: "task-menu",
    show: async (context) => {
      await thread(context);
      context.terminal.mockInput.pressKey("m");
      await context.terminal.waitForFrame((frame) => frame.includes("Clear hold"));
    },
  },
  {
    name: "agent-picker",
    show: async (context) => {
      await thread(context);
      context.terminal.mockInput.pressKey("A");
      await context.terminal.waitForFrame((frame) => frame.includes("Reassign #"));
    },
  },
  {
    name: "theme-picker",
    show: async ({ terminal }) => {
      terminal.mockInput.pressKey("t", { ctrl: true });
      await terminal.waitForFrame((frame) => frame.includes("Watch theme"));
    },
  },
  { name: "read-only", worker: true },
];

async function capture(scene: Scene, width: number, height: number): Promise<string> {
  const board = watchBoard(scene.worker ? "worker" : "owner", { doneOnly: scene.doneOnly });

  const controller = new WatchController(board.source, {
    writer: board.writer,
    now: () => WATCH_GALLERY_NOW,
    debounceMs: 0,
  });

  await using terminal = await createTestRenderer({ width, height, kittyKeyboard: true });

  try {
    await controller.load();
    controller.connection("live");
    await controller.events(board.events);

    mount(tui, terminal.renderer, controller, theme, null, () => {});

    await scene.show?.({ controller, board, terminal, width });
    await terminal.renderOnce();

    return galleryFrame(terminal.captureCharFrame(), terminal.captureSpans(), theme);
  } catch (cause) {
    throw new Error(`Could not capture ${scene.name} at ${width}×${height}`, { cause });
  } finally {
    controller.stop();
  }
}

function firstDifference(name: string, expected: string, actual: string): string {
  const before = expected.split("\n");
  const after = actual.split("\n");
  const length = Math.max(before.length, after.length);
  let start = 0;

  while (start < length && before[start] === after[start]) start += 1;

  const removed = before.slice(start, start + 3);
  const added = after.slice(start, start + 3);

  return [
    `--- ${name} (committed)`,
    `+++ ${name} (rendered)`,
    `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");
}

async function run(update: boolean): Promise<void> {
  if (update) await mkdir(directory, { recursive: true });

  const mismatches: string[] = [];
  const names = new Set<string>();

  for (const scene of scenes) {
    for (const [width, height] of dimensions) {
      if (scene.narrow && width >= 100) continue;

      const name = `${scene.name}-${width}.txt`;
      names.add(name);

      const actual = await capture(scene, width, height);
      const file = Bun.file(join(directory, name));
      const expected = (await file.exists()) ? await file.text() : null;

      if (actual === expected) continue;

      if (update) await Bun.write(file, actual);
      else if (expected === null) mismatches.push(`${name}: missing`);
      else mismatches.push(firstDifference(name, expected, actual));
    }
  }

  const obsolete = (await readdir(directory))
    .filter((name) => name.endsWith(".txt") && !names.has(name))
    .sort();

  if (mismatches.length > 0 || obsolete.length > 0) {
    if (mismatches.length > 0)
      process.stderr.write(
        `${mismatches.join("\n")}\nTo refresh, run bun run watch:gallery --update.\n`,
      );

    for (const name of obsolete) process.stderr.write(`${name}: obsolete gallery snapshot\n`);

    process.exitCode = 1;

    return;
  }

  process.stdout.write(
    `${update ? "Generated" : "Verified"} ${names.size} Watch gallery snapshots.\n`,
  );
}

const args = process.argv.slice(2);

if (args.length > 1 || (args.length === 1 && args[0] !== "--update")) {
  process.stderr.write("Usage: bun run watch:gallery [--update]\n");
  process.exitCode = 1;
} else {
  await run(args[0] === "--update");
}
