import { spawn } from "node:child_process";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import type { BoardClient } from "../client";
import type { Environment } from "../config";
import { named } from "../naming";
import { type OpenTui, mount } from "./app";
import { type WatchPlace, listenForNavigation } from "./control";
import { WatchController, type WatchSource } from "./controller";
import { programStatus } from "./program-status";
import type { Theme } from "./theme";
import { frameText, render } from "./view";

const REFRESH_MS = 30_000;

/** OpenTUI's runtimes: Bun 1.3.14+, or Node 26.4+ with --experimental-ffi. */
const NODE_MIN: readonly [number, number] = [26, 4];

function nodeVersion(): [number, number] {
  const [major, minor] = process.versions.node.split(".").map(Number);

  return [major ?? 0, minor ?? 0];
}

/**
 * Under Node, OpenTUI needs `--experimental-ffi`. Returns the exit code of a child started with
 * it, or null when this process can load OpenTUI itself. The child gets `env`, so a host that
 * runs the CLI with its own environment (a board token it minted) passes that environment on, and
 * a host that relaunches before minting anything never mints twice.
 */
export async function relaunchForFfi(
  env: Environment = process.env,
  argv: readonly string[] = process.argv,
): Promise<number | null> {
  if (process.versions.bun !== undefined) return null;

  const [major, minor] = nodeVersion();

  if (major < NODE_MIN[0] || (major === NODE_MIN[0] && minor < NODE_MIN[1])) {
    throw new BoardError(
      "INVALID",
      "runtime_too_old",
      named(
        `beachbar tui needs Bun 1.3.14 or newer, or Node 26.4 or newer (this is Node ${process.versions.node}).`,
      ),
      ["bunx @beachside/beachbar tui", "beachbar tui --once   (one plain-text frame, any runtime)"],
    );
  }

  if (process.execArgv.includes("--experimental-ffi")) return null;

  const script = argv[1];

  if (script === undefined) return null;

  return await new Promise<number>((resolve) => {
    const child = spawn(
      process.execPath,
      ["--experimental-ffi", "--no-warnings", ...process.execArgv, script, ...argv.slice(2)],
      { stdio: "inherit", env: { ...env } },
    );

    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** OpenTUI, or a usage error when the optional dependency is not installed. */
async function loadOpenTui(): Promise<OpenTui> {
  try {
    return await import("@opentui/core");
  } catch (cause) {
    throw new BoardError(
      "INVALID",
      "tui_unavailable",
      named(
        `beachbar tui cannot load OpenTUI, an optional dependency that this install left out: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
      [
        "reinstall without --omit=optional (or --no-optional)",
        "beachbar tui --once   (one plain-text frame, any runtime)",
      ],
    );
  }
}

/** `--once` draws at a fixed width, so scripts and tests get the same frame in any terminal. */
export const ONCE_WIDTH = 40;

/** One plain-text frame, for scripts, tests and terminals without OpenTUI. */
export async function watchOnce(
  board: WatchSource,
  width = ONCE_WIDTH,
  height = 500,
): Promise<string> {
  const controller = new WatchController(board, { compact: true });

  await controller.load();

  if (controller.signedOut) {
    throw new BoardError(
      "UNAUTHORIZED",
      "token_refused",
      controller.state.error ?? "token refused",
      ["beachbar token renew <token-id>   (as the board owner)", "beachbar doctor"],
    );
  }

  if (controller.state.snapshot === null) {
    throw new BoardError("UNAVAILABLE", "watch_failed", controller.state.error ?? "no board", [
      "beachbar doctor",
    ]);
  }

  controller.connection("live");

  const lines = frameText(render(controller.state, controller.now(), width, height)).split("\n");
  const footer = lines.pop() ?? "";

  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

  return [...lines, "", footer].join("\n");
}

const BUN_MIN: readonly [number, number, number] = [1, 3, 14];

function bunTooOld(version: string): boolean {
  const parts = version.split(".").map((part) => Number.parseInt(part, 10) || 0);

  for (let index = 0; index < BUN_MIN.length; index += 1) {
    const have = parts[index] ?? 0;
    const need = BUN_MIN[index] ?? 0;

    if (have !== need) return have < need;
  }

  return false;
}

/** The full-screen watch. Resolves when the viewer quits. */
export async function watch(
  board: BoardClient,
  theme: Theme,
  env: Environment,
  thread: number | null = null,
  place?: WatchPlace,
  noMouse = false,
): Promise<void> {
  const bun = process.versions.bun;

  if (bun !== undefined && bunTooOld(bun)) {
    throw new BoardError(
      "INVALID",
      "runtime_too_old",
      named(`beachbar tui needs Bun 1.3.14 or newer (this is Bun ${bun}).`),
      ["bun upgrade", "beachbar tui --once   (one plain-text frame, any runtime)"],
    );
  }

  // A dynamic import keeps OpenTUI, and its native library, out of every other command.
  const tui = await loadOpenTui();
  const controller = new WatchController(board, { writer: board });

  const renderer = await tui.createCliRenderer({
    exitOnCtrlC: false,
    screenMode: "alternate-screen",
    useMouse: !noMouse && env.BEACHBAR_WATCH_MOUSE !== "off",
    enableMouseMovement: false,
    targetFps: 30,
  });

  const status = programStatus(env, process.stderr.isTTY, (text) => process.stderr.write(text));
  let stopped = false;
  let refresh: ReturnType<typeof setInterval> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let subscription: ReturnType<BoardClient["subscription"]> | null = null;
  let wake: () => void = () => {};
  let quit: () => void = () => {};
  let initial = thread === null && place === undefined ? null : { thread, place };
  let control: Awaited<ReturnType<typeof listenForNavigation>> = null;

  const done = new Promise<void>((resolve) => {
    quit = resolve;
  });

  /** Stop background reads, keeping the navigation socket until the pane closes. */
  const halt = (closeControl = true): void => {
    if (refresh !== null) clearInterval(refresh);

    if (retry !== null) clearTimeout(retry);

    refresh = null;
    retry = null;

    if (closeControl) {
      control?.close();
      control = null;
    }

    controller.stop();
    subscription?.close();
    wake();
  };

  try {
    const view = mount(
      tui,
      renderer,
      controller,
      theme,
      status,
      () => {
        stopped = true;
        halt();
        quit();
      },
      {
        followTerminalPalette: true,
        onControllerChange: () => {
          if (!stopped && controller.signedOut) halt(false);
        },
      },
    );

    const redraw = (): void => {
      if (stopped) return;

      if (controller.signedOut) halt(false);

      view.redraw();
    };

    control = await listenForNavigation(
      board.watchScope(),
      env.REX_BLOCK,
      (target, destination) => {
        if (stopped) return false;

        initial = null;

        if (controller.navigate(target, destination) === "redraw") redraw();

        return true;
      },
    );

    if (stopped) return;

    refresh = setInterval(() => void controller.load().then(redraw), REFRESH_MS);
    void controller.load().then(() => {
      if (
        initial !== null &&
        !stopped &&
        !controller.signedOut &&
        controller.state.screen === "channel"
      )
        controller.navigate(initial.thread, initial.place);

      redraw();
    });

    void (async () => {
      let failures = 0;

      while (!stopped && !controller.signedOut) {
        subscription = board.subscription({
          mode: "all",
          thread: null,
          once: false,
          peek: true,
          timeoutMs: 0,
          taskRefusals: true,
        });

        try {
          await subscription.run(6 * 3_600_000, (frame) => {
            if (stopped) return true;

            failures = 0;
            controller.connection("live");

            if (frame.type === "events") void controller.events(frame.events);

            redraw();

            return stopped;
          });
        } catch (cause) {
          if (cause instanceof BoardError && cause.code === "UNAUTHORIZED") {
            controller.signOut(cause.message);
            redraw();

            return;
          }
        }

        if (stopped || controller.signedOut) return;

        failures += 1;
        controller.connection("reconnecting");
        redraw();
        await new Promise<void>((resolve) => {
          wake = resolve;
          retry = setTimeout(resolve, Math.min(30_000, 1000 * 2 ** failures));
        });
      }
    })();

    await done;
  } finally {
    stopped = true;
    halt();
    const tab = controller.tabStatus();

    status?.("idle", "beachbar tui closed", tab.board, tab.title);
    renderer.destroy();
    await renderer.closed;
  }
}
