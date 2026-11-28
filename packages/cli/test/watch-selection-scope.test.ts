import { expect, test } from "bun:test";

import { line, paneHeader, span } from "../src/watch/frame";
import { loadTheme } from "../src/watch/theme";
import { WatchPane } from "../src/watch/ui/pane";
import { constrainPaneSelections } from "../src/watch/ui/pointer";

test("Watch text selection stays in its starting pane", async () => {
  const tui = await import("@opentui/core");
  const { createTestRenderer } = await import("@opentui/core/testing");

  await using terminal = await createTestRenderer({ width: 48, height: 12, useMouse: true });

  const root = new tui.BoxRenderable(terminal.renderer, {
    id: "panes",
    width: "100%",
    height: "100%",
    flexDirection: "row",
  });

  const theme = loadTheme("ocean", {});
  const activations: string[] = [];

  constrainPaneSelections(tui, terminal.renderer);
  terminal.renderer.root.add(root);

  for (const name of ["left", "right"]) {
    const pane = new WatchPane(tui, terminal.renderer, name, {
      onFocus: () => activations.push(name),
      onItem: (key) => activations.push(key),
    });

    root.add(pane.box);
    pane.update({
      width: 24,
      theme,
      content: {
        header: paneHeader(`#${name}`, 24),
        lines: [line(span(` ${name} pane message text.`)), line(span(` more ${name} text.`))],
        anchors: new Map([
          ["thread:1", 0],
          ["thread:2", 1],
        ]),
      },
    });
  }

  await terminal.renderOnce();

  await terminal.mockMouse.drag(2, 3, 12, 3);
  expect(terminal.renderer.getSelection()?.focus).toEqual({ x: 12, y: 3 });
  expect(terminal.renderer.getSelection()?.getSelectedText()).toContain("eft pane");

  await terminal.mockMouse.drag(2, 3, 36, 3, tui.MouseButton.LEFT, { modifiers: { shift: true } });
  expect(terminal.renderer.getSelection()?.focus).toEqual({ x: 23, y: 3 });
  expect(terminal.renderer.getSelection()?.getSelectedText()).toContain("pane message");
  expect(terminal.renderer.getSelection()?.getSelectedText()).not.toContain("right");

  await terminal.mockMouse.drag(25, 3, 1, 4);
  expect(terminal.renderer.getSelection()?.focus).toEqual({ x: 24, y: 4 });
  expect(terminal.renderer.getSelection()?.getSelectedText()).toContain("right");
  expect(terminal.renderer.getSelection()?.getSelectedText()).not.toContain("left");
  expect(activations).toEqual([]);
});
