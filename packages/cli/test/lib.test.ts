import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BoardError, type SavedBoard, boardFromEnv, openSavedBoard, run } from "../src/lib";

function configWith(boards: Record<string, SavedBoard>, currentBoard: string | null): string {
  const path = join(mkdtempSync(join(tmpdir(), "beachbar-lib-")), "config.json");

  writeFileSync(path, JSON.stringify({ servers: {}, boards, currentBoard }));

  return path;
}

const saved = {
  server: "default",
  id: "b_one",
  url: "https://bar.example.com/b/b_one",
  token: "env:OWNER_TOKEN",
  agent: "owner",
};

describe("the beachbar library", () => {
  test("opens a saved board by name, resolving env: secrets", () => {
    const env = { BEACHBAR_CONFIG: configWith({ fix: saved }, null), OWNER_TOKEN: "bbr_x" };
    const opened = openSavedBoard(env, "fix");

    expect(opened.name).toBe("fix");
    expect(opened.saved.id).toBe("b_one");
    expect(opened.client.url).toBe(saved.url);
  });

  test("falls back to the current board, and names a missing one", () => {
    const env = { BEACHBAR_CONFIG: configWith({ fix: saved }, "fix"), OWNER_TOKEN: "bbr_x" };

    expect(openSavedBoard(env).name).toBe("fix");

    const failure = (() => {
      try {
        openSavedBoard(env, "other");
      } catch (cause) {
        return cause;
      }

      return null;
    })();

    expect(failure).toBeInstanceOf(BoardError);
    expect(failure instanceof BoardError ? failure.reason : null).toBe("board_not_saved");
  });

  test("reads an agent's board from its environment", () => {
    expect(boardFromEnv({})).toBeNull();
    expect(
      boardFromEnv({ BEACHBAR_URL: "https://bar.example.com/b/b_one", BEACHBAR_TOKEN: "bbr_y" })
        ?.url,
    ).toBe("https://bar.example.com/b/b_one");
  });

  test("runs the CLI in process and returns its exit code", async () => {
    const out: string[] = [];

    const code = await run(
      ["version"],
      {},
      {
        out: (text) => out.push(text),
        err: () => {},
        stdin: async () => "",
      },
    );

    expect(code).toBe(0);
    expect(out.join("")).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("prints a harness page and refuses an unknown harness", async () => {
    const out: string[] = [];
    const io = { out: (text: string) => out.push(text), err: () => {}, stdin: async () => "" };

    expect(await run(["guide", "claude-code"], {}, io)).toBe(0);
    expect(out.join("")).toContain("# Beachbar in Claude Code");
    expect(await run(["guide", "cursor"], {}, io)).not.toBe(0);
  });
});
