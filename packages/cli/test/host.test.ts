import { afterEach, describe, expect, test } from "bun:test";

import { BoardClient, type Io, mcpSetup, run } from "../src/lib";
import { installedPack } from "../src/integrations";
import { named, setCommandPrefix } from "../src/naming";
import { stubSkill } from "../src/skill";

function capture() {
  const lines: string[] = [];

  const io: Io = {
    out: (text) => lines.push(text),
    err: (text) => lines.push(text),
    stdin: async () => "",
  };

  return { lines, io };
}

afterEach(() => setCommandPrefix(undefined));

describe("running under a host's command prefix", () => {
  test("rewrites command mentions, not prose", () => {
    setCommandPrefix("beachside board");

    expect(named("run beachbar task take --next")).toBe("run beachside board task take --next");
    expect(named("beachbar board create x")).toBe("beachside board create x");
    expect(named("beachbar board saved")).toBe("beachside board ls");
    expect(named("beachbar board ls")).toBe("beachside board ls");
    expect(named("run `beachbar board`")).toBe("run `beachside board`");
    expect(named("source <(beachbar completion zsh)")).toBe("source <(beachside completion zsh)");
    expect(named("beachbar login --url u")).toBe("beachside board server add <name> --url u");
    expect(named("bunx @beachside/beachbar tui")).toBe("bunx @beachside/cli board tui");
    expect(named("beachbar is a board; No beachbar server")).toBe(
      "beachbar is a board; No beachbar server",
    );
  });

  test("leaves text alone under its own name", () => {
    expect(named("beachbar board create x")).toBe("beachbar board create x");
  });

  test("help, hints and errors name the host's commands", async () => {
    const help = capture();

    expect(await run(["help"], {}, help.io, { commandPrefix: "beachside board" })).toBe(0);
    expect(help.lines.join("\n")).toContain("beachside board tui");
    expect(help.lines.join("\n")).not.toMatch(/\bbeachbar (task|board|tui|status) /);

    const failed = capture();

    const empty = { servers: {}, boards: {}, currentBoard: null, watch: { theme: null } };

    expect(
      await run(["status"], {}, failed.io, {
        commandPrefix: "beachside board",
        config: { load: () => empty },
      }),
    ).toBe(5);
    expect(failed.lines.join("\n")).toContain("beachside board create <name>");
  });

  test("a host's config replaces the file, and is read-only without save", async () => {
    const { io, lines } = capture();

    const code = await run(["board", "use", "fix"], {}, io, {
      commandPrefix: "beachside board",
      config: {
        load: () => ({
          servers: {},
          boards: {
            fix: {
              server: "s",
              id: "b_1",
              url: "https://x.test/b/b_1",
              token: "t",
              agent: "owner",
            },
          },
          currentBoard: null,
          watch: { theme: null },
        }),
      },
    });

    expect(code).not.toBe(0);
    expect(lines.join("\n")).toContain("cannot change the config");
  });

  test("the Rex pack and the skill run the host's CLI", () => {
    setCommandPrefix("beachside board");

    expect(installedPack()).toContain('command = { "beachside", "board" }, boards = { "ls" }');

    setCommandPrefix(undefined);
    expect(installedPack()).toContain('command = { "beachbar" }, boards = { "board", "saved" }');
    expect(stubSkill()).toContain("`beachside board guide`");
    expect(stubSkill()).toContain("npm install -g @beachside/cli");
  });
});

describe("tui scopes and MCP setup", () => {
  test("a scope key replaces the token, so fresh tokens find the same tui", () => {
    const url = "https://bar.test/b/b_1";

    expect(new BoardClient(url, "t1", null, "me").watchScope()).toBe(
      new BoardClient(url, "t2", null, "me").watchScope(),
    );
    expect(new BoardClient(url, "t1", null).watchScope()).not.toBe(
      new BoardClient(url, "t2", null).watchScope(),
    );
  });

  test("an MCP setup refers to the environment, or carries a minted token", () => {
    const plain = mcpSetup("https://bar.test/b/b_1/", null);

    expect(plain.url).toBe("https://bar.test/b/b_1/mcp");
    expect(plain.mcpJson.mcpServers.beachbar.headers.Authorization).toBe(
      "Bearer ${BEACHBAR_TOKEN}",
    );

    const minted = mcpSetup("https://bar.test/b/b_1", {
      id: "tk_1",
      agent: "worker-1",
      role: "worker",
      token: "bbr_secret",
      createdAt: 0,
      expiresAt: null,
      revokedAt: null,
    });

    expect(minted.env.BEACHBAR_TOKEN).toBe("bbr_secret");
    expect(minted.mcpJson.mcpServers.beachbar.headers.Authorization).toBe("Bearer bbr_secret");
    expect(minted.header).toBe("Authorization: Bearer bbr_secret");
  });
});
