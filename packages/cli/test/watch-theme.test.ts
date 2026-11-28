import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BUILT_IN_THEMES, STYLE_ROLES, loadTheme, terminalTheme } from "../src/watch/theme";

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

describe("Watch terminal palette", () => {
  test("uses the reported Rex custom scheme for text and semantic colors", () => {
    const theme = terminalTheme({
      defaultBackground: "#0a1620",
      defaultForeground: "#ececea",
      palette: [null, "#ef4444", "#10b981", "#f59e0b", "#14b8a6", "#ec4899"],
    });

    expect(theme?.name).toBe("terminal");
    expect(theme?.styles).toMatchObject({
      text: { fg: "#ececea", bg: "#0a1620" },
      accent: { fg: "#14b8a6" },
      ping: { fg: "#f59e0b" },
      warn: { fg: "#f59e0b" },
      positive: { fg: "#10b981" },
      info: { fg: "#ec4899" },
      error: { fg: "#ef4444" },
      surface: { fg: "#ececea", bg: "#121d27" },
      cursor: { fg: "#ececea", bg: "#1d2731" },
      selected: { fg: "#ececea", bg: "#2e3840" },
    });
  });

  test("shades surfaces toward the terminal foreground on a light scheme", () => {
    const theme = terminalTheme({
      defaultBackground: "#fdf6e3",
      defaultForeground: "#586e75",
      palette: [null, "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682"],
    });

    expect(theme?.styles).toMatchObject({
      text: { fg: "#586e75", bg: "#fdf6e3" },
      surface: { fg: "#586e75", bg: "#f7f1df" },
      cursor: { fg: "#586e75", bg: "#efeada" },
      selected: { fg: "#586e75", bg: "#e3e0d1" },
      muted: { fg: "#8d9a98", bg: "#fdf6e3" },
      rule: { fg: "#cfd0c4", bg: "#fdf6e3" },
      accent: { fg: "#268bd2" },
      badge: { fg: "#fdf6e3", bg: "#b58900" },
    });
  });

  test("uses the foreground for missing, invalid, or background-colored ANSI slots", () => {
    const theme = terminalTheme({
      defaultBackground: "#0a1620",
      defaultForeground: "#ececea",
      palette: [null, "#ef4444", "#0A1620", "invalid", null],
    });

    expect(theme?.styles).toMatchObject({
      text: { fg: "#ececea", bg: "#0a1620" },
      error: { fg: "#ef4444" },
      positive: { fg: "#ececea" },
      ping: { fg: "#ececea" },
      accent: { fg: "#ececea" },
      info: { fg: "#ececea" },
    });
  });

  test("leaves the indexed fallback available when terminal defaults are unusable", () => {
    expect(
      terminalTheme({ defaultBackground: null, defaultForeground: "#ececea", palette: [] }),
    ).toBeNull();
    expect(
      terminalTheme({ defaultBackground: "#0a1620", defaultForeground: null, palette: [] }),
    ).toBeNull();
    expect(
      terminalTheme({ defaultBackground: "#0a1620", defaultForeground: "invalid", palette: [] }),
    ).toBeNull();
    expect(
      terminalTheme({ defaultBackground: "#0a1620", defaultForeground: "#0A1620", palette: [] }),
    ).toBeNull();

    const fallback = loadTheme("terminal", {}).styles;

    expect(fallback.text).toMatchObject({ fg: "default", bg: "default" });
    expect(fallback.accent.fg).toBe(4);
    expect(fallback.ping.fg).toBe(3);
  });
});
