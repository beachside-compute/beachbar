import { spawn } from "node:child_process";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import type { BoardClient } from "../client";
import type { Environment } from "../config";
import { type OpenTui, mount } from "./app";
import { WatchController } from "./controller";
import { programStatus } from "./program-status";
import type { Theme } from "./theme";
import { frameText } from "./view";

const REFRESH_MS = 30_000;

/** OpenTUI's runtimes: Bun 1.3.14+, or Node 26.4+ with --experimental-ffi. */
const NODE_MIN: readonly [number, number] = [26, 4];

function nodeVersion(): [number, number] {
  const [major, minor] = process.versions.node.split(".").map(Number);

  return [major ?? 0, minor ?? 0];
}

/**
 * Under Node, OpenTUI needs `--experimental-ffi`. Returns the exit code of a child started with
 * it, or null when this process can load OpenTUI itself.
 */
export async function relaunchForFfi(): Promise<number | null> {
  if (process.versions.bun !== undefined) return null;

  const [major, minor] = nodeVersion();

  if (major < NODE_MIN[0] || (major === NODE_MIN[0] && minor < NODE_MIN[1])) {
    throw new BoardError(
      "INVALID",
      "runtime_too_old",
      `beachbar watch needs Bun 1.3.14 or newer, or Node 26.4 or newer (this is Node ${process.versions.node}).`,
      [
        "bunx @beachside/beachbar watch",
        "beachbar watch --once   (one plain-text frame, any runtime)",
      ],
    );
  }

  if (process.execArgv.includes("--experimental-ffi")) return null;

  const script = process.argv[1];

  if (script === undefined) return null;

  return await new Promise<number>((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-ffi",
        "--no-warnings",
        ...process.execArgv,
        script,
        ...process.argv.slice(2),
      ],
      {
        stdio: "inherit",
      },
    );

    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** One plain-text frame, for scripts, tests and terminals without OpenTUI. */
export async function watchOnce(
  board: BoardClient,
  width: number,
  height: number,
): Promise<string> {
  const controller = new WatchController(board);

  await controller.load();

  if (controller.state.error !== null && controller.state.snapshot === null) {
    throw new BoardError("UNAVAILABLE", "watch_failed", controller.state.error, [
      "beachbar doctor",
    ]);
  }

  controller.connection("live");

  const lines = frameText(controller.frame(width, height)).split("\n");
  const footer = lines.pop() ?? "";

  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

  return [...lines, "", footer].join("\n");
}

/** The full-screen watch. Resolves when the viewer quits. */
export async function watch(board: BoardClient, theme: Theme, env: Environment): Promise<void> {
  // A dynamic import keeps OpenTUI, and its native library, out of every other command.
  const tui: OpenTui = await import("@opentui/core");
  const controller = new WatchController(board);

  const renderer = await tui.createCliRenderer({
    exitOnCtrlC: false,
    screenMode: "alternate-screen",
    useMouse: false,
    targetFps: 30,
  });

  const status = programStatus(env, process.stderr.isTTY, (text) => process.stderr.write(text));
  let stopped = false;
  let quit: () => void = () => {};

  const done = new Promise<void>((resolve) => {
    quit = resolve;
  });

  const stop = (): void => {
    stopped = true;
    quit();
  };

  const view = mount(tui, renderer, controller, theme, status, stop);
  const refresh = setInterval(() => void controller.load().then(view.redraw), REFRESH_MS);

  void controller.load().then(view.redraw);

  void (async () => {
    let failures = 0;

    while (!stopped) {
      const subscription = board.subscription({
        mode: "all",
        thread: null,
        once: false,
        peek: true,
        timeoutMs: 0,
      });

      try {
        await subscription.run(6 * 3_600_000, (frame) => {
          failures = 0;
          controller.connection("live");

          if (frame.type === "events") void controller.events(frame.events).then(view.redraw);
          else view.redraw();

          return stopped;
        });
      } catch (cause) {
        if (cause instanceof BoardError && cause.code === "UNAUTHORIZED") {
          controller.state.error = cause.message;
          controller.connection("reconnecting");
          view.redraw();

          return;
        }
      }

      if (stopped) return;

      failures += 1;
      controller.connection("reconnecting");
      view.redraw();
      await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** failures)));
    }
  })();

  await done;
  clearInterval(refresh);
  status?.("idle", "beachbar watch closed");
  renderer.destroy();
  await renderer.closed;
}
