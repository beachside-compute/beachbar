import { mkdir } from "node:fs/promises";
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

async function key(controller: WatchController, name: string): Promise<void> {
  if ((await controller.key(name)) !== "redraw") {
    throw new Error(`Gallery key ${name} did not change the Watch screen`);
  }
}

async function screen(
  { controller, terminal }: GalleryContext,
  input: string,
  name: WatchState["screen"],
): Promise<void> {
  terminal.mockInput.pressKey(input);
  await terminal.waitFor(() => controller.state.screen === name);
}

async function thread({ controller, board, width }: GalleryContext): Promise<void> {
  controller.openThread(board.threadId);
  await controller.opened();

  if (controller.state.thread?.root.id !== board.threadId) {
    throw new Error(`The gallery thread #${board.threadId} did not load`);
  }

  if (width >= 150) await key(controller, "tab");
}

async function query({ controller, board }: GalleryContext): Promise<void> {
  await key(controller, "/");
  const changed = Promise.withResolvers<void>();
  const redraw = controller.onChange;

  const timeout = setTimeout(
    () => changed.reject(new Error("The gallery Jump search did not finish")),
    2_000,
  );

  controller.onChange = () => {
    redraw();

    if (controller.state.jump?.results.some((result) => result.group === "Messages")) {
      changed.resolve();
    }
  };

  try {
    controller.updateInput(board.jumpQuery);
    await changed.promise;
  } finally {
    clearTimeout(timeout);
    controller.onChange = redraw;
  }

  if (!controller.state.jump?.results.some((result) => result.group === "Messages")) {
    throw new Error("The gallery Jump query did not return a message");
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
  context.controller.state.taskFilter = filter;
}

const scenes: Scene[] = [
  { name: "feed" },
  {
    name: "direct",
    show: async ({ controller, board, terminal }) => {
      const channel = (await board.source.channels()).find(({ name }) => isDirectChannel(name));

      if (channel === undefined) throw new Error("The gallery fixture has no direct channel");

      controller.navigate(null, { channel: channel.name });
      await terminal.waitFor(() => controller.state.channel?.threads != null);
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
    show: async ({ controller, board, terminal }) => {
      await key(controller, "/");
      const agent = baseOf(board.agentName);

      controller.updateInput(`@${agent}`);
      await controller.dispatch({ kind: "jump-open", key: `agent:${agent}` });
      await terminal.waitFor(() => controller.state.agent?.loading === false);
    },
  },
  { name: "sidebar", narrow: true, show: (context) => screen(context, "h", "sidebar") },
  { name: "jump-empty", show: ({ controller }) => key(controller, "/") },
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
      await key(context.controller, "d");
    },
  },
  {
    name: "task-menu",
    show: async (context) => {
      await thread(context);
      await key(context.controller, "m");
    },
  },
  {
    name: "agent-picker",
    show: async (context) => {
      await thread(context);
      await key(context.controller, "A");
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

    const mounted = mount(tui, terminal.renderer, controller, theme, null, () => {});

    await scene.show?.({ controller, board, terminal, width });
    mounted.redraw();
    await terminal.renderOnce();

    return galleryFrame(terminal.captureCharFrame(), terminal.captureSpans(), theme);
  } catch (cause) {
    throw new Error(`Could not capture ${scene.name} at ${width}×${height}`, { cause });
  } finally {
    controller.stop();
  }
}

async function run(update: boolean): Promise<void> {
  if (update) await mkdir(directory, { recursive: true });

  const mismatches: string[] = [];
  let count = 0;

  for (const scene of scenes) {
    for (const [width, height] of dimensions) {
      if (scene.narrow && width >= 100) continue;

      const name = `${scene.name}-${width}.txt`;
      const actual = await capture(scene, width, height);
      const file = Bun.file(join(directory, name));
      const expected = (await file.exists()) ? await file.text() : null;
      count += 1;

      if (actual === expected) continue;

      if (update) await Bun.write(file, actual);
      else if (expected === null) mismatches.push(`${name}: missing`);
      else {
        const lines = expected.split("\n");
        const line = actual.split("\n").findIndex((text, index) => text !== lines[index]);

        mismatches.push(`${name}: differs${line < 0 ? "" : ` at line ${line + 1}`}`);
      }
    }
  }

  if (mismatches.length > 0) {
    process.stderr.write(
      `${mismatches.join("\n")}\nTo refresh, run bun run watch:gallery --update.\n`,
    );
    process.exitCode = 1;

    return;
  }

  process.stdout.write(`${update ? "Generated" : "Verified"} ${count} Watch gallery snapshots.\n`);
}

const args = process.argv.slice(2);

if (args.length > 1 || (args.length === 1 && args[0] !== "--update")) {
  process.stderr.write("Usage: bun run watch:gallery [--update]\n");
  process.exitCode = 1;
} else {
  await run(args[0] === "--update");
}
