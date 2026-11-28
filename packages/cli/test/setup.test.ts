import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import { COMMANDS, GLOBAL_FLAGS } from "../src/commands";
import { complete } from "../src/completion";
import {
  addRex,
  installedPack,
  previewRexOutput,
  removeRex,
  rexPaths,
  rexStatus,
} from "../src/integrations";
import { chooseLocations, setupSkill, skillLocations } from "../src/skill";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "beachbar-setup-"));
}

describe("beachbar integrations add rex", () => {
  test("adds the pack beside the user's init.lua once, and rm restores the file", async () => {
    const home = scratch();
    const init = join(home, ".config", "rex", "init.lua");
    const mine = 'rex.bind("cmd+k", "palette")\nreturn';

    mkdirSync(join(home, ".config", "rex"), { recursive: true });
    writeFileSync(init, mine);

    const paths = rexPaths({ HOME: home }, undefined);

    await addRex(paths, { force: false, dryRun: false });
    await addRex(paths, { force: false, dryRun: false });

    expect(readFileSync(paths.pack, "utf8")).toBe(installedPack);
    const installedInit = readFileSync(init, "utf8");

    expect(installedInit.match(/require\("beachbar"\)/g)).toHaveLength(1);
    expect(installedInit).toContain(`require("beachbar")\n${mine}`);
    expect((await rexStatus(paths)).installed).toBe(true);

    await removeRex(paths, false);

    expect(readFileSync(init, "utf8")).toBe(mine);
    expect((await rexStatus(paths)).pack.state).toBe("missing");
  });

  test("moves an old installer-managed require ahead of a Lua return", async () => {
    const paths = rexPaths({ REX_CONFIG: join(scratch(), "init.lua") }, undefined);
    const mine = 'rex.bind("cmd+k", "palette")\nreturn';
    const managed = '-- Added by `beachbar integrations add rex`.\nrequire("beachbar")\n';

    writeFileSync(paths.init, `${mine}\n\n${managed}`);
    writeFileSync(paths.pack, installedPack);

    const changes = await addRex(paths, { force: false, dryRun: false });

    expect(changes[1]?.result).toBe("updated");
    expect(readFileSync(paths.init, "utf8")).toBe(`${managed}${mine}\n\n`);
    expect((await addRex(paths, { force: false, dryRun: false }))[1]?.result).toBe("unchanged");
  });

  test("refuses to overwrite a beachbar.lua it did not write unless forced", async () => {
    const dir = scratch();
    const paths = rexPaths({ REX_CONFIG: join(dir, "init.lua") }, undefined);

    writeFileSync(paths.pack, "-- my own beachbar.lua\n");

    const refused = await addRex(paths, { force: false, dryRun: false }).catch((cause) => cause);

    expect(refused).toBeInstanceOf(BoardError);
    expect(readFileSync(paths.pack, "utf8")).toBe("-- my own beachbar.lua\n");

    await addRex(paths, { force: true, dryRun: false });

    expect(readFileSync(paths.pack, "utf8")).toBe(installedPack);
  });

  test("restores the init and pack when Rex rejects the install", async () => {
    const paths = rexPaths({ REX_CONFIG: join(scratch(), "init.lua") }, undefined);
    const init = "-- my Rex configuration\n";
    const pack = "-- my previous pack\n";

    writeFileSync(paths.init, init);
    writeFileSync(paths.pack, pack);

    const validationError = new Error("invalid Rex config");

    const install = addRex(paths, {
      force: true,
      dryRun: false,
      validate: async (path) => {
        expect(readFileSync(path, "utf8")).toContain('require("beachbar")');
        expect(readFileSync(paths.pack, "utf8")).toBe(installedPack);
        throw validationError;
      },
    });

    await expect(install).rejects.toBe(validationError);
    expect(readFileSync(paths.init, "utf8")).toBe(init);
    expect(readFileSync(paths.pack, "utf8")).toBe(pack);
  });
});

describe("Rex terminal excerpts", () => {
  test("removes controls and provides the exact printable excerpt for preview", () => {
    const wide = "深".repeat(35);
    const output = previewRexOutput(`\u001b[31m build passed \u001b[0m\r\n\t${wide}\n`, {});

    expect(output.body).toBe(`build passed \n  ${wide}`);
    expect(output.lines).toEqual(["build passed ", `  ${"深".repeat(31)}`, "深".repeat(4)]);
  });

  test("rejects Beachbar credentials before displaying a preview", () => {
    const boardToken = ["bbr_", "a".repeat(43)].join("");

    expect(() => previewRexOutput(`export BEACHBAR_TOKEN=${boardToken}`, {})).toThrow("credential");
    expect(() => previewRexOutput("escaped sentinel", { BEACHBAR_ADMIN_KEY: "sentinel" })).toThrow(
      "credential",
    );
    expect(() => previewRexOutput("\x1b[31m\x1b[0m", {})).toThrow("empty");
  });
});

describe("beachbar skill setup", () => {
  test("leaves a copy that npx skills add installed alone", async () => {
    const home = scratch();
    const env = { HOME: home };
    const [shared] = await skillLocations(env, null);

    mkdirSync(join(home, ".agents", "skills", "beachbar"), { recursive: true });
    writeFileSync(shared?.path ?? "", "---\nname: beachbar\n---\nthe full guide\n");

    const [change] = await Promise.all(
      chooseLocations(await skillLocations(env, null), []).map((location) =>
        setupSkill(location, { force: false, dryRun: false }),
      ),
    );

    expect(change?.result).toBe("skipped");
    expect(readFileSync(shared?.path ?? "", "utf8")).toContain("the full guide");
  });
});

describe("shell completion", () => {
  const words = (line: string[]) =>
    complete(line, COMMANDS, GLOBAL_FLAGS, { HOME: scratch() }).candidates.map(
      (candidate) => candidate.value,
    );

  test("offers the next word of multi-word commands and their arguments", () => {
    expect(words(["task", ""])).toContain("take");
    expect(words(["integrations", "add", ""])).toEqual(["rex"]);
    expect(words(["--board", "fix", "task", ""])).toContain("done");
  });
});
