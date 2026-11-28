import { describe, expect, test } from "bun:test";

import type { Form } from "../src/watch/management";
import { loadTheme } from "../src/watch/theme";
import { WatchComposer } from "../src/watch/ui/composer";
import { themeColor } from "../src/watch/ui/styled";

const docked = {
  title: "Message #general",
  hint: "⇥ post as task",
  value: "",
  width: 64,
  height: 16,
  dimmed: false,
  collapsed: true,
};

describe("native Watch composer", () => {
  test("collapses with muted chrome and separates focus from the task shortcut", async () => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    await using setup = await createTestRenderer({ width: docked.width, height: docked.height });
    const theme = loadTheme("ocean", {});
    const composer = new WatchComposer(tui, setup.renderer, "test-composer", () => {});
    const clicks: string[] = [];
    setup.renderer.root.add(composer.box);

    composer.update(
      { ...docked, onFocus: () => clicks.push("focus"), onTask: () => clicks.push("task") },
      theme,
    );
    await setup.renderOnce();

    expect(composer.box.height).toBe(1);
    expect(composer.box.border).toBe(false);
    expect(composer.editor).toBeUndefined();

    const frame = setup.captureCharFrame().split("\n")[0] ?? "";
    expect(frame).toStartWith(" Message #general");
    expect(frame.trimEnd()).toEndWith("⇥ post as task");
    expect(frame).not.toContain("│");

    const row = setup.captureSpans().lines[0]?.spans;
    const label = row?.find(({ text }) => text.includes("Message #general"));
    expect(label?.fg.toInts()).toEqual(themeColor(tui, theme.styles.muted.fg).toInts());
    expect(label?.bg.toInts()).toEqual(themeColor(tui, theme.styles.text.bg, true).toInts());

    await setup.mockMouse.click(3, 0);
    await setup.mockMouse.click(docked.width - 7, 0);
    expect(clicks).toEqual(["focus", "task"]);
  });

  const variants: [Form, string][] = [
    [{ action: "post", channel: "general", title: "Message #general" }, "Write a message…"],
    [
      { action: "new", channel: "general", title: "New task in #general" },
      "What should be done, and how we know it is done",
    ],
    [{ action: "reply", id: 45, title: "Reply as syn" }, "Write a reply…"],
    [
      { action: "dm", channel: "dm", recipient: "worker-1", title: "Message worker-1" },
      "Write a message…",
    ],
    [{ action: "done", id: 45, title: "Result for #45" }, "What changed, and where"],
    [{ action: "release", id: 45, title: "Handoff note for #45" }, "What changed, and where"],
  ];

  test.each(variants)("uses a full native editor for %o", async (form, placeholder) => {
    const tui = await import("@opentui/core");
    const { createTestRenderer } = await import("@opentui/core/testing");
    await using setup = await createTestRenderer({ width: docked.width, height: docked.height });
    const theme = loadTheme("ocean", {});
    const composer = new WatchComposer(tui, setup.renderer, "test-composer", () => {});
    setup.renderer.root.add(composer.box);

    composer.update({ ...docked, title: form.title, form }, theme);
    const editor = composer.editor;

    if (editor === undefined) throw new Error("Composer editor did not mount");

    editor.focus();
    await setup.renderOnce();

    expect(composer.box.height).toBe(5);
    expect(composer.box.title).toBe(form.title);
    expect(composer.box.borderColor.toInts()).toEqual(
      themeColor(tui, theme.styles.accent.fg).toInts(),
    );
    expect(editor.placeholder).toBe(placeholder);
    expect(editor.backgroundColor.toInts()).toEqual(composer.box.backgroundColor.toInts());

    const place = setup
      .captureSpans()
      .lines[editor.y]?.spans.find(({ text }) => text.includes(placeholder));

    expect(place?.bg.toInts()).toEqual(composer.box.backgroundColor.toInts());
  });
});
