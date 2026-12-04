import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import type { Subprocess } from "bun";
import { z } from "zod";

import { BoardInfo, Envelope, MintedToken } from "@beachside-internal/beachbar-protocol";

export const ADMIN_KEY = "test-admin-key-0123456789abcdefghij";

export interface LocalWorker {
  origin: string;
  objectDatabases(className: string): string[];
  stop(checkStorage?: () => void): Promise<void>;
}

const serviceDir = resolve(import.meta.dir, "../../service");
const serviceConfig = join(serviceDir, "wrangler.jsonc");

const ServiceConfig = z.looseObject({
  name: z.string(),
  main: z.string(),
  compatibility_date: z.string(),
  vars: z.record(z.string(), z.json()).optional(),
});

interface PlatformFixture {
  tenants: boolean;
  defaultUsage?: "off";
  guardRoot?: string;
  allowedOrigins?: string;
}

const testVars = {
  BEACHBAR_ADMIN_KEY: ADMIN_KEY,
  TYPESAFE_API_KEY: "",
  OPENROUTER_API_KEY: "",
};

async function platformConfigs(scratch: string, platform: PlatformFixture): Promise<string[]> {
  const source = ServiceConfig.parse(Bun.JSONC.parse(await Bun.file(serviceConfig).text()));
  const service = join(scratch, "beachbar.json");
  const bridge = join(scratch, "bridge.json");

  const vars = {
    ...source.vars,
    ...testVars,
    BEACHBAR_HOSTED: platform.tenants ? "true" : undefined,
    BEACHBAR_ALLOWED_ORIGINS: platform.allowedOrigins,
    BEACHBAR_USAGE: platform.defaultUsage,
    BEACHBAR_GUARD_ROOT_KEY: platform.guardRoot,
  };

  await Bun.write(
    service,
    JSON.stringify({ ...source, main: resolve(serviceDir, source.main), vars }),
  );
  await Bun.write(
    bridge,
    JSON.stringify({
      name: "beachbar-test-bridge",
      main: resolve(import.meta.dir, "fixtures/platform-bridge.ts"),
      compatibility_date: source.compatibility_date,
      durable_objects: {
        bindings: [
          { name: "TEST_REGISTRY", class_name: "RegistryObject", script_name: source.name },
        ],
      },
      services: [
        { binding: "BEACHBAR", service: source.name },
        { binding: "CONTROL", service: source.name, entrypoint: "PlatformControl" },
        { binding: "OPERATOR", service: source.name, entrypoint: "PlatformOperator" },
        { binding: "PROXY", service: source.name, entrypoint: "BoardProxy" },
      ],
    }),
  );

  return ["--config", bridge, "--config", service];
}

export async function startLocalWorker(platform?: PlatformFixture): Promise<LocalWorker> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const scratch = mkdtempSync(join(tmpdir(), "beachbar-e2e-"));
  const state = join(scratch, "state");
  const logPath = join(scratch, "wrangler.log");
  let child: Subprocess | undefined;

  async function stop(checkStorage?: () => void): Promise<void> {
    try {
      if (child !== undefined) {
        child.kill();
        await child.exited;
        child = undefined;
      }

      checkStorage?.();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  const origin = `http://127.0.0.1:${port}`;

  try {
    const config =
      platform === undefined
        ? Object.entries(testVars).flatMap(([name, value]) => ["--var", `${name}:${value}`])
        : await platformConfigs(scratch, platform);

    const log = Bun.file(logPath);
    child = Bun.spawn(
      [
        "bunx",
        "--no-install",
        "wrangler",
        "dev",
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--persist-to",
        state,
        "--show-interactive-dev-session=false",
        ...config,
      ],
      {
        cwd: serviceDir,
        stdout: "ignore",
        stderr: log,
        env: {
          ...process.env,
          XDG_CONFIG_HOME: join(scratch, "config"),
          WRANGLER_SEND_METRICS: "false",
          CI: "true",
        },
      },
    );

    const health = "/health";
    const deadline = Date.now() + 60_000;

    while (child.exitCode === null && Date.now() < deadline) {
      try {
        const response = await fetch(origin + health);

        if (response.ok) {
          return {
            origin,
            objectDatabases: (className) =>
              readdirSync(state, { recursive: true, encoding: "utf8" })
                .filter(
                  (path) =>
                    dirname(path).endsWith(`-${className}`) &&
                    /^[a-f0-9]{64}\.sqlite$/.test(basename(path)),
                )
                .sort()
                .map((path) => join(state, path)),
            stop,
          };
        }
      } catch {
        // Wrangler has not started listening yet.
      }

      await Bun.sleep(250);
    }

    throw new Error(`wrangler dev did not start on ${origin}\n${await log.text()}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

/** A hosted tenant's public board routes live under `/v1/t/<tenant>`. */
export function hostedUrl(worker: LocalWorker, tenant: string, path: string): string {
  return `${worker.origin}/v1/t/${tenant}${path}`;
}

/** Calls a private entrypoint through the test bridge: `rpc` is PlatformControl. */
export async function platformCall(
  worker: LocalWorker,
  method: string,
  input: Record<string, z.core.util.JSONType>,
  scope: "rpc" | "operator" | "proxy" | "registry" = "rpc",
): Promise<z.infer<typeof Envelope>> {
  const response = await fetch(`${worker.origin}/__${scope}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });

  if (response.status !== 200) throw new Error(`Bridge call ${method} returned ${response.status}`);

  return Envelope.parse(await response.json());
}

export function success(result: z.infer<typeof Envelope>): z.core.util.JSONType {
  if (!result.ok) throw new Error(`Unexpected Beachbar error: ${result.error.reason}`);

  return result.data;
}

/** Provisions a tenant and creates one hosted board owned by `u.owner`. */
export async function hostedBoard(
  worker: LocalWorker,
  tenant: string,
  name: string,
  plan: z.core.util.JSONType = null,
): Promise<BoardInfo> {
  success(await platformCall(worker, "provision", { id: tenant, plan }));

  return BoardInfo.parse(
    success(await platformCall(worker, "createBoard", { id: tenant, name, owner: "u.owner" })),
  );
}

/** Mints a token on a hosted board, for an agent unless the name is `u.<handle>`. */
export async function hostedToken(
  worker: LocalWorker,
  tenant: string,
  board: string,
  agent: string,
  role = "owner",
  ttlSeconds = 86_400,
): Promise<MintedToken> {
  const kind = agent.startsWith("u.") ? "human" : "agent";

  return MintedToken.parse(
    success(
      await platformCall(worker, "mintToken", { id: tenant, board, agent, kind, role, ttlSeconds }),
    ),
  );
}
