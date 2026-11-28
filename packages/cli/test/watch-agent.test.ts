import { expect, test } from "bun:test";

import { mount } from "../src/watch/app";
import { WatchController } from "../src/watch/controller";
import { loadTheme } from "../src/watch/theme";
import { WATCH_GALLERY_NOW, watchBoard } from "./fixtures/watch-board";

for (const width of [46, 120]) {
  test(`Agent profile shows scoped tasks, recent activity and openable sub-agents at ${width} columns`, async () => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    const board = watchBoard();
    const reads: [string, number][] = [];

    const controller = new WatchController(
      {
        ...board.source,
        tasks: async (state, channel) =>
          (await board.source.tasks(state, channel)).map((task) =>
            task.id === 5 ? { ...task, assignee: "worker-1" } : task,
          ),
        recentAgentMessages: async (name, limit) => {
          reads.push([name, limit]);

          return board.source.recentAgentMessages(name, limit);
        },
      },
      { writer: board.writer, now: () => WATCH_GALLERY_NOW },
    );

    await controller.load();
    controller.connection("live");

    await using setup = await createTestRenderer({ width, height: 43, useMouse: true });
    const view = mount(tui, setup.renderer, controller, loadTheme("ocean", {}), null, () => {});

    await controller.key("/");
    controller.updateInput("@worker-1");
    await controller.dispatch({
      kind: "overlay-activate",
      action: { kind: "jump", key: "agent:worker-1" },
    });
    view.redraw();
    await setup.waitFor(() => controller.state.agent?.loading === false);
    const captured = await setup.waitForFrame((frame) => frame.includes("2:30 PM"));

    expect(reads).toEqual([["worker-1", 10]]);
    expect(captured).toContain("WORKER");
    expect(captured).toContain("idle");
    expect(captured).toContain("seen 2m");
    expect(captured).toContain("Holding");
    expect(captured).toContain("holder=worker-1");
    expect(captured).toContain("in 13m if quiet");
    expect(captured).toContain("Assigned");
    expect(captured).toContain("for=worker-1");
    expect(captured).toContain("Recent");
    expect(captured).toMatch(/#general · #4 +2:30 PM/);
    expect(captured).toContain("Sub-agents");

    const lines = captured.split("\n");

    const y = lines.findIndex((line) => {
      const main = width >= 100 ? line.slice(31) : line;

      return main.includes("└ ● reviewer") && main.includes("#12");
    });

    const x = lines[y]?.lastIndexOf("reviewer") ?? -1;

    if (x < 0 || y < 0) throw new Error("No sub-agent row");

    await setup.mockMouse.click(x, y);
    await setup.renderOnce();
    expect(controller.state.agent?.name).toBe("worker-1");

    await setup.mockMouse.click(x, y);
    await setup.renderOnce();
    expect(controller.state.agent?.name).toBe("worker-1/reviewer");
    expect(reads).toEqual([
      ["worker-1", 10],
      ["worker-1/reviewer", 10],
    ]);

    await controller.key("escape");
    expect(controller.state.agent?.name).toBe("worker-1");
    expect(controller.state.selected).toBe("agent:worker-1/reviewer");
  });
}
