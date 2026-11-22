// Builds the package: the `beachbar` binary (dist/main.js), the library (dist/lib.js), and the
// library's declarations under dist/types. The protocol package is internal, so its declarations
// ship inside dist/types and imports of it are rewritten to relative paths.
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");
const types = join(dist, "types");
const protocolIndex = join(types, "protocol", "src", "index");

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { cwd: root, stdout: "inherit", stderr: "inherit" });

  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${result.exitCode})`);
}

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);

    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

rmSync(dist, { recursive: true, force: true });

run([
  "bun",
  "build",
  "src/main.ts",
  "src/lib.ts",
  "--target",
  "node",
  "--format",
  "esm",
  "--splitting",
  "--outdir",
  "dist",
  "--external",
  "zod",
  "--external",
  "@opentui/core",
]);

run(["bunx", "tsc", "-p", "tsconfig.lib.json"]);

/** A relative specifier with the `.js` extension NodeNext consumers need. */
function withExtension(from: string, specifier: string): string {
  if (/\.(js|json)$/.test(specifier)) return specifier;

  const base = join(dirname(from), specifier);

  if (existsSync(`${base}.d.ts`)) return `${specifier}.js`;

  if (existsSync(join(base, "index.d.ts"))) return `${specifier}/index.js`;

  return specifier;
}

for (const path of files(types).filter((file) => file.endsWith(".d.ts"))) {
  const text = readFileSync(path, "utf8");
  const target = relative(dirname(path), protocolIndex).replaceAll("\\", "/");
  const protocol = target.startsWith(".") ? target : `./${target}`;

  const rewritten = text
    .replaceAll('"@beachside-internal/beachbar-protocol"', `"${protocol}"`)
    .replace(/(from |import\()"(\.{1,2}\/[^"]*)"/g, (_match, lead: string, specifier: string) => {
      return `${lead}"${withExtension(path, specifier)}"`;
    });

  if (rewritten !== text) writeFileSync(path, rewritten);
}

cpSync(join(root, "../../LICENSE"), join(root, "LICENSE"));
