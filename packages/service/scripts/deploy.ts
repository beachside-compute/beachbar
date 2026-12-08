// `bun run deploy`: deploys the Worker to your Cloudflare account. On the first deploy it creates
// the admin key, stores it as a Worker secret and saves it to your beachbar config through
// `beachbar login`, so the key is never printed.
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

const serviceDir = resolve(import.meta.dir, "..");
const cli = resolve(serviceDir, "../cli/src/main.ts");

interface Ran {
  code: number;
  out: string;
}

function wrangler(args: string[], stdin?: string): Ran {
  const result = Bun.spawnSync(["bunx", "wrangler", ...args], {
    cwd: serviceDir,
    stdin: stdin === undefined ? "inherit" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "inherit",
  });

  return { code: result.exitCode, out: result.stdout.toString() };
}

if (wrangler(["whoami"]).code !== 0) {
  console.log("Not logged in to Cloudflare; starting wrangler login.");

  if (
    Bun.spawnSync(["bunx", "wrangler", "login"], {
      cwd: serviceDir,
      stdio: ["inherit", "inherit", "inherit"],
    }).exitCode !== 0
  ) {
    process.exit(1);
  }
}

const deployed = wrangler(["deploy"]);

process.stdout.write(deployed.out);

if (deployed.code !== 0) process.exit(deployed.code);

const url = /https:\/\/[^\s]+\.workers\.dev/.exec(deployed.out)?.[0] ?? null;
const secrets = wrangler(["secret", "list", "--format", "json"]);
const hasKey = secrets.code === 0 && secrets.out.includes('"BEACHBAR_ADMIN_KEY"');

if (hasKey) {
  console.log("\nThe admin key already exists. To use this deployment from another machine:");
  console.log(
    `  beachside board server add default --url ${url ?? "<worker url>"} --admin-key -   (key on stdin)`,
  );
  process.exit(0);
}

const adminKey = randomBytes(32).toString("base64url");

if (wrangler(["secret", "put", "BEACHBAR_ADMIN_KEY"], adminKey).code !== 0) {
  console.error("Could not store the admin key as a Worker secret.");
  process.exit(1);
}

if (url === null) {
  console.error("Deployed, but the Worker URL was not in wrangler's output. Run:");
  console.error("  wrangler secret put BEACHBAR_ADMIN_KEY   (a new key), then");
  console.error(
    "  beachside board server add default --url <worker url> --admin-key -   (the same key on stdin)",
  );
  process.exit(1);
}

// The secret takes a moment to reach the edge.
for (let attempt = 0; attempt < 10; attempt += 1) {
  const login = Bun.spawnSync(["bun", cli, "login", "--url", url, "--admin-key", "-"], {
    stdin: new TextEncoder().encode(adminKey),
    stdout: "inherit",
    stderr: attempt === 9 ? "inherit" : "pipe",
  });

  if (login.exitCode === 0) {
    console.log(
      "\nThe admin key is saved only in your beachbar config (mode 0600). Copy it to a vault",
    );
    console.log(
      "if you will log in from another machine; `wrangler secret put BEACHBAR_ADMIN_KEY` rotates it.",
    );
    console.log("next: beachbar board create <name>");
    process.exit(0);
  }

  await Bun.sleep(3_000);
}

console.error(
  "Deployed and stored the key, but logging in failed. Rotate the key and log in by hand.",
);

process.exit(1);
