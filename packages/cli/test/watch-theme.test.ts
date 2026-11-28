import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILT_IN_THEMES, STYLE_ROLES, loadTheme } from "../src/watch/theme";

describe("watch redesign themes", () => {
  test("derives all roles for each built-in palette", () => {
    expect(STYLE_ROLES).toHaveLength(17);
    expect(BUILT_IN_THEMES).toContain("beachbar");
    expect(BUILT_IN_THEMES).toContain("ocean");

    for (const name of BUILT_IN_THEMES) {
      const theme = loadTheme(name, {});

      expect(Object.keys(theme.styles)).toEqual([...STYLE_ROLES]);

      if (name === "mono") {
        for (const style of Object.values(theme.styles)) {
          expect(style.fg).toBe("default");
          expect(style.bg).toBe("default");
        }
      }
    }

    const beachbar = loadTheme("beachbar", {}).styles;
    const ocean = loadTheme("ocean", {}).styles;
    const tide = loadTheme("tide", {}).styles;
    const terminal = loadTheme(null, {}).styles;

    expect(beachbar.surface.bg).toBe("#251329");
    expect(beachbar.warn.fg).toBe("#ffc93c");
    expect(beachbar.badge).toMatchObject({ fg: "#1e0f24", bg: "#ff5a8a" });
    expect(ocean.surface.bg).toBe("#0b1020");
    expect(ocean.cursor.bg).toBe("#171b2a");
    expect(ocean.cursor.bg).not.toBe(ocean.selected.bg);
    expect(ocean.warn.fg).toBe("#ffb38a");
    expect(ocean.mention).toMatchObject({ fg: "#ef4f91", bg: "#1e2950", bold: true });
    expect(tide.surface.bg).toBe(tide.text.bg);
    expect(tide.warn.fg).toBe(tide.ping.fg);
    expect(terminal.badge).toMatchObject({ fg: 3, reverse: true, bold: true });
  });

  test("existing theme files inherit new roles and may override them", () => {
    const directory = mkdtempSync(join(tmpdir(), "beachbar-watch-theme-"));
    const path = join(directory, "reef.json");
    const base = loadTheme("ocean", {}).styles;

    try {
      writeFileSync(path, '{"extends":"ocean","styles":{"accent":{"fg":4}}}');

      const inherited = loadTheme(path, {}).styles;

      expect(inherited.accent.fg).toBe(4);
      expect(inherited.surface).toEqual(base.surface);
      expect(inherited.mention).toEqual(base.mention);

      writeFileSync(path, '{"extends":"ocean","styles":{"mention":{"bg":4,"underline":true}}}');

      expect(loadTheme(path, {}).styles.mention).toEqual({
        ...base.mention,
        bg: 4,
        underline: true,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
