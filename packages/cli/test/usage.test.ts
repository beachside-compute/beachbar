import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { UsageReport } from "@beachside-internal/beachbar-protocol";

import { type Environment, loadConfig, saveConfig } from "../src/config";
import { run } from "../src/run";

const startsAt = Date.UTC(2026, 10, 1);
const endsAt = Date.UTC(2026, 11, 1);
const totals = { messages: 1234, reads: 5678, guardChecks: 0 };

const unlimited: UsageReport = {
  period: { startsAt, endsAt },
  counting: false,
  plan: null,
  totals,
  days: [{ day: "2026-11-01", ...totals }],
  boards: [],
};

async function cli(argv: string[], env: Environment) {
  const stdout: string[] = [];
  const stderr: string[] = [];

  const code = await run(argv, env, {
    out: (text) => stdout.push(text),
    err: (text) => stderr.push(text),
    stdin: async () => {
      throw new Error("Expected a noninteractive command");
    },
  });

  return { code, out: stdout.join("\n"), err: stderr.join("\n") };
}

test("usage shows limits for the selected admin server and includes the full report as JSON", async () => {
  const hosted: UsageReport = {
    ...unlimited,
    counting: true,
    plan: {
      messages: 50_000,
      reads: 2_000_000,
      guardChecks: 0,
      retentionDays: 60,
      boards: 12,
      cycleAnchor: startsAt,
    },
  };

  const localKey = crypto.randomUUID();
  const hostedKey = crypto.randomUUID();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.method !== "GET" || new URL(request.url).pathname !== "/v1/usage") {
        return new Response(null, { status: 404 });
      }

      const offered = request.headers.get("Authorization");

      if (offered === `Bearer ${localKey}`) return Response.json({ ok: true, data: unlimited });

      if (offered === `Bearer ${hostedKey}`) return Response.json({ ok: true, data: hosted });

      return new Response(null, { status: 401 });
    },
  });

  const dir = mkdtempSync(join(tmpdir(), "beachbar-cli-usage-"));

  try {
    const env = {
      BEACHBAR_CONFIG: join(dir, "config.json"),
      BEACHBAR_ADMIN_URL: server.url.origin,
      BEACHBAR_ADMIN_KEY: localKey,
      HOSTED_ADMIN_KEY: hostedKey,
    };

    saveConfig(env, {
      ...loadConfig(env),
      servers: { hosted: { url: server.url.origin, adminKey: "env:HOSTED_ADMIN_KEY" } },
    });

    const local = await cli(["usage"], env);
    expect(local.code).toBe(0);
    expect(local.err).toBe("");
    expect(local.out).toContain("Counting off");
    expect(local.out).toContain("Messages  1,234 / unlimited");
    expect(local.out).toContain("next: beachbar usage --help");

    const named = await cli(["usage", "--server", "hosted"], env);
    expect(named.code).toBe(0);
    expect(named.err).toBe("");
    expect(named.out).toContain("Counting on");
    expect(named.out).toContain("Reads  5,678 / 2,000,000");
    expect(named.out).toContain("Guard checks  0 / 0");
    expect(named.out).toContain("Retention  60 days");
    expect(named.out).toContain("Board limit  12");

    const json = await cli(["usage", "--server", "hosted", "--json"], env);
    expect(json.code).toBe(0);
    expect(json.err).toBe("");
    expect(JSON.parse(json.out)).toEqual({
      ok: true,
      data: hosted,
      next: ["beachbar usage --help"],
    });
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI preserves a server-provided quota retry timestamp", async () => {
  const error = {
    code: "RATE_LIMITED",
    reason: "read_limit",
    message: "The monthly read limit is reached.",
    next: ["beachbar usage"],
    retryAt: endsAt,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return Response.json({ ok: false, error }, { status: 429 });
    },
  });

  try {
    const result = await cli(["--json", "read"], {
      BEACHBAR_URL: `${server.url.origin}/v1/b/b_aaaaaaaaaaaaaaaaaaaa`,
      BEACHBAR_TOKEN: crypto.randomUUID(),
    });

    expect(result.code).toBe(7);
    expect(JSON.parse(result.out)).toEqual({ ok: false, error });
  } finally {
    await server.stop(true);
  }
});
