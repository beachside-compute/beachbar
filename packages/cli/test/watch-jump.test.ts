import { expect, test } from "bun:test";
import { directChannel } from "@beachside-internal/beachbar-protocol";

import { mount } from "../src/watch/app";
import { cells } from "../src/watch/cells";
import { WatchController } from "../src/watch/controller";
import { loadTheme } from "../src/watch/theme";
import { themeColor } from "../src/watch/ui/styled";
import { WATCH_GALLERY_NOW as NOW, watchBoard } from "./fixtures/watch-board";

test.each([46, 96, 160])(
  "renders aligned Jump columns and group spacing at %i columns",
  async (width) => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    await using terminal = await createTestRenderer({ width, height: 40 });
    const controller = new WatchController(watchBoard().source, { now: () => NOW });

    try {
      await controller.load();

      const open = controller.state.snapshot?.tasks.find(({ id }) => id === 5);
      const stale = controller.state.snapshot?.tasks.find(({ id }) => id === 8);

      if (open === undefined || stale === undefined) throw new Error("Missing palette tasks");

      const brief = "Match this much longer preview which clips at the task state column.";

      const tasks = [
        { ...open, brief, assignee: "worker/" + "a".repeat(32) },
        { ...stale, brief, id: 1234 },
      ];

      const direct = directChannel("syn", "worker-2");

      controller.state.jump = {
        index: 0,
        query: "match",
        resultsFocused: false,
        results: [
          ...tasks.map((task) => ({
            group: "Tasks" as const,
            key: `task:${task.id}`,
            label: `#${task.id} ${task.brief}`,
            target: { kind: "thread" as const, id: task.id, task },
          })),
          ...["general", "rate-limits", direct].map((name) => ({
            group: "Channels" as const,
            key: `channel:${name}`,
            label: name,
            target: { kind: "channel" as const, name },
          })),
          ...["worker-1", "worker-1/reviewer", "syn"].map((name) => ({
            group: "Agents" as const,
            key: `agent:${name}`,
            label: name,
            target: { kind: "agent" as const, name },
          })),
        ],
      };

      const theme = loadTheme("ocean", {});
      mount(tui, terminal.renderer, controller, theme, null, () => {});
      await terminal.renderOnce();

      const frame = terminal.captureCharFrame().split("\n");
      const styles = terminal.captureSpans().lines;

      const find = (id: string) => {
        const node = terminal.renderer.root.findDescendantById(id);

        if (node === undefined) throw new Error(`Missing native Jump node ${id}`);

        return node;
      };

      const panel = find("watch-overlay-panel");
      const row = (key: string) => find(`watch-overlay-row:${key}`);
      const text = (key: string) => frame[row(key).y] ?? "";

      const span = (key: string, contents: string) =>
        styles[row(key).y]?.spans.find(({ text }) => text.includes(contents));

      expect(panel.width).toBe(width < 100 ? width : 88);
      expect(panel.y).toBe(6);

      for (const group of ["Tasks", "Channels", "Agents"]) {
        expect(row(`space:${group}`).y).toBe(row(`group:${group}`).y - 1);
        expect(
          text(`space:${group}`)
            .slice(panel.x + 1, panel.x + panel.width - 1)
            .trim(),
        ).toBe("");
      }

      const first = text("task:5").slice(text("task:5").indexOf("◆"));
      const second = text("task:1234").slice(text("task:1234").indexOf("◆"));

      expect(first).toContain("◆ #5    Match");
      expect(second).toContain("◆ #1234 Match");
      expect(cells(first.slice(0, first.indexOf("Match")))).toBe(
        cells(second.slice(0, second.indexOf("Match"))),
      );
      expect(first.indexOf("open") + 4).toBe(second.indexOf("stale") + 5);
      expect(first).toMatch(width < 100 ? /open +│/ : /open for a{11}… +│/);
      expect(second).toMatch(width < 100 ? /stale +│/ : /stale +worker-3 +│/);
      expect((span("task:5", "Match")?.attributes ?? 0) & tui.TextAttributes.UNDERLINE).toBe(
        tui.TextAttributes.UNDERLINE,
      );

      expect(text("channel:rate-limits")).toContain("# rate-limits private");
      expect(text(`channel:${direct}`)).toContain("» worker-2");
      const muted = themeColor(tui, theme.styles.muted.fg).toInts();
      const warning = themeColor(tui, theme.styles.warn.fg).toInts();
      expect(span(`channel:${direct}`, "1")?.fg.toInts()).toEqual(muted);
      expect(span("agent:worker-1", "◐")?.fg.toInts()).toEqual(warning);
      expect(text("agent:worker-1")).toContain("holding #4");
      expect(text("agent:worker-1/reviewer")).toContain("reviewer via worker-1");
      expect(span("agent:worker-1/reviewer", "via worker-1")?.fg.toInts()).toEqual(muted);
      expect(text("agent:syn")).toContain("OWNER");
    } finally {
      controller.stop();
    }
  },
);

test("Jump ranks matching online agents above their idle parent before applying the result cap", async () => {
  const controller = new WatchController(watchBoard().source, { now: () => NOW });

  try {
    await controller.load();
    await controller.key("/");
    controller.updateInput("@worker");

    const agents = controller.state.jump?.results.map(({ key }) => key);

    expect(agents).toHaveLength(5);
    expect(agents?.slice(0, 3)).toEqual([
      "agent:worker-1/reviewer",
      "agent:worker-2",
      "agent:rate-limit-integration-audit-worker-long-name",
    ]);
  } finally {
    controller.stop();
  }
});
