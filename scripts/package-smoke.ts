// Packs @beachside/beachbar exactly as it would be published, installs the tarball into an empty
// project with npm, and runs the installed binary under Node.
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const packageDir = join(root, "packages/cli");
const work = mkdtempSync(join(tmpdir(), "beachbar-smoke-"));

function run(command: string[], cwd: string): string {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;

  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed (${result.exitCode}):\n${output}`);
  }

  return result.stdout.toString();
}

run(["bun", "pm", "pack", "--destination", work], packageDir);

const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));

if (tarball === undefined) throw new Error("bun pm pack produced no tarball");

const consumer = join(work, "consumer");

run(["mkdir", "-p", consumer], work);

writeFileSync(join(consumer, "package.json"), '{ "name": "consumer", "private": true }\n');

run(["npm", "install", "--no-audit", "--no-fund", join(work, tarball)], consumer);

// The package ships no binary: `beachside board` runs its CLI through `run()`, as this host does.
if (existsSync(join(consumer, "node_modules/.bin/beachbar")))
  throw new Error("the package still installs a beachbar binary");

writeFileSync(
  join(consumer, "board.mjs"),
  `import { run } from "@beachside/beachbar";

const io = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
  stdin: async () => "",
};

process.exitCode = await run(process.argv.slice(2), process.env, io, {
  commandPrefix: "beachside board",
});
`,
);

const bin = join(consumer, "board.mjs");
const version = run(["node", bin, "version"], consumer).trim();
const help = run(["node", bin, "help"], consumer);
const guide = run(["node", bin, "guide"], consumer);
const schema = JSON.parse(run(["node", bin, "schema"], consumer));

if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`unexpected version output: ${version}`);

if (!help.includes("beachside board task take")) throw new Error("help is missing agent commands");

if (!help.includes("beachside board tui")) throw new Error("help is missing beachside board tui");

if (!guide.includes("Worker loop") || guide.startsWith("---")) throw new Error("guide is wrong");

if (!run(["node", bin, "integrations", "ls"], consumer).includes("rex"))
  throw new Error("integrations ls does not list rex");

if (!Array.isArray(schema.data.commands) || schema.data.commands.length < 20) {
  throw new Error("schema lists too few commands");
}

const missing = Bun.spawnSync(["node", bin, "status"], {
  cwd: consumer,
  env: { PATH: process.env.PATH ?? "", HOME: work },
  stdout: "pipe",
  stderr: "pipe",
});

if (missing.exitCode !== 5 || !missing.stderr.toString().includes("BEACHBAR_URL")) {
  throw new Error(`status without a board should exit 5 with a hint, got ${missing.exitCode}`);
}

// OpenTUI is optional and needs Node 26.4+, so npm leaves it out on older Node; `tui` asks for
// Node 26.4+ or Bun there before it loads anything.
const nodeVersion = run(["node", "-p", "process.versions.node"], consumer).trim();
const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);

if (major > 26 || (major === 26 && minor >= 4)) {
  const tui = Bun.spawnSync(["bun", "-e", 'await import("@opentui/core"); console.log("ok")'], {
    cwd: consumer,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (tui.stdout.toString().trim() !== "ok") {
    throw new Error(
      `@opentui/core does not load from the installed package:\n${tui.stderr.toString()}`,
    );
  }
} else if (existsSync(join(consumer, "node_modules/@opentui/core"))) {
  throw new Error(`npm on Node ${nodeVersion} was expected to leave out @opentui/core`);
}

// The library loads under Node and its declarations type-check in a strict consumer.
writeFileSync(
  join(consumer, "use.mts"),
  `import { BoardClient, BoardError, VERSION, openSavedBoard, run, type MintedToken } from "@beachside/beachbar";

const minted: MintedToken | null = null;
const client: BoardClient = new BoardClient("https://example.com/b/b_test", "bbr_test", null);

try {
  openSavedBoard({ BEACHBAR_CONFIG: "/nonexistent/config.json" }, "nope");
} catch (cause) {
  if (!(cause instanceof BoardError) || cause.reason !== "board_not_saved") throw cause;
}

const code: number = await run(["version"], {}, { out: () => {}, err: () => {}, stdin: async () => "" });

console.log(JSON.stringify({ version: VERSION, code, url: client.url, minted }));
`,
);

writeFileSync(
  join(consumer, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: ["node"],
    },
    files: ["use.mts"],
  }),
);

run(
  ["npm", "install", "--no-audit", "--no-fund", "typescript@5.9.3", "@types/node@22.20.5"],
  consumer,
);

run(["node_modules/.bin/tsc", "-p", "tsconfig.json"], consumer);

const used = JSON.parse(run(["node", "use.mts"], consumer));

if (used.version !== version || used.code !== 0)
  throw new Error(`library smoke failed: ${JSON.stringify(used)}`);

// Without optional dependencies (headless sandboxes, CI) the CLI and library still work under a
// host's prefix, and OpenTUI's native library is never installed.
const headless = join(work, "headless");

run(["mkdir", "-p", headless], work);

writeFileSync(
  join(headless, "package.json"),
  '{ "name": "headless", "private": true, "type": "module" }\n',
);

run(
  ["npm", "install", "--omit=optional", "--no-audit", "--no-fund", join(work, tarball)],
  headless,
);

if (existsSync(join(headless, "node_modules/@opentui/core")))
  throw new Error("--omit=optional still installed @opentui/core");

writeFileSync(
  join(headless, "host.mjs"),
  `import { run } from "@beachside/beachbar";

const lines = [];
const io = { out: (text) => lines.push(text), err: (text) => lines.push(text), stdin: async () => "" };
const code = await run(["help"], {}, io, { commandPrefix: "beachside board" });

console.log(JSON.stringify({ code, help: lines.join("\\n") }));
`,
);

const hosted = JSON.parse(run(["node", "host.mjs"], headless));

if (hosted.code !== 0 || !hosted.help.includes("beachside board tui"))
  throw new Error("help under a host prefix does not name beachside board tui");

if (/\bbeachbar (task|board|tui|status) /.test(hosted.help))
  throw new Error("help under a host prefix still names beachbar commands");

console.log(
  `package smoke passed: ${tarball} (beachbar ${version}) installs and runs under Node, and its library loads and type-checks`,
);
