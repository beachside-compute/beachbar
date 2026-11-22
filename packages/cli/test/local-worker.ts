import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Subprocess } from "bun";

export const ADMIN_KEY = "test-admin-key-0123456789abcdefghij";

export interface LocalWorker {
  origin: string;
  stop(): Promise<void>;
}

const serviceDir = resolve(import.meta.dir, "../../service");

/** Starts the real Worker under `wrangler dev` (workerd) with fresh storage. */
export async function startLocalWorker(): Promise<LocalWorker> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const state = mkdtempSync(join(tmpdir(), "beachbar-e2e-"));

  const child: Subprocess = Bun.spawn(
    [
      "bunx",
      "wrangler",
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      state,
      "--var",
      `BEACHBAR_ADMIN_KEY:${ADMIN_KEY}`,
      // A local .dev.vars may hold real guard keys; the tests expect patterns only.
      "--var",
      "TYPESAFE_API_KEY:",
      "--var",
      "OPENROUTER_API_KEY:",
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: serviceDir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
    },
  );

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/health`);

      if (response.ok) return { origin, stop: async () => stop(child) };
    } catch {
      // Not listening yet.
    }

    if (child.exitCode !== null) break;

    await Bun.sleep(250);
  }

  await stop(child);
  throw new Error(`wrangler dev did not start on ${origin}`);
}

async function stop(child: Subprocess): Promise<void> {
  child.kill();
  await child.exited;
}
