import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { z } from "zod";

import { CreatedBoard, Envelope } from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  TENANT_DOMAIN,
  type LocalWorker,
  hostedPath,
  startLocalWorker,
} from "./local-worker";

async function request(
  url: string,
  method: string,
  credential: string | null,
  body?: z.core.util.JSONType,
) {
  const headers = new Headers({ "Content-Type": "application/json" });

  if (credential !== null) headers.set("Authorization", `Bearer ${credential}`);

  const response = await fetch(url, { method, headers, body: JSON.stringify(body) });

  return { status: response.status, result: Envelope.parse(await response.json()) };
}

function data(result: z.infer<typeof Envelope>) {
  if (!result.ok) throw new Error(`Unexpected Beachbar error: ${result.error.reason}`);

  return result.data;
}

function sealedRows(worker: LocalWorker): string[] {
  return worker.objectDatabases("RegistryObject").flatMap((path) => {
    const db = new Database(path, { readonly: true });

    try {
      if (db.query("SELECT 1 FROM sqlite_schema WHERE name = 'guard_key'").get() === null)
        return [];

      return db
        .query<{ sealed: string }, []>("SELECT sealed FROM guard_key")
        .all()
        .map(({ sealed }) => sealed);
    } finally {
      db.close();
    }
  });
}

test("a hosted tenant admin configures only its own sealed guard key", async () => {
  const root = randomBytes(32).toString("base64url");
  const apiKey = randomBytes(32).toString("base64url");
  const worker = await startLocalWorker({ tenants: true, guardRoot: root });

  try {
    const id = "guardcase";
    const otherId = "guardpeer";
    const host = `${id}.${TENANT_DOMAIN}`;
    const otherHost = `${otherId}.${TENANT_DOMAIN}`;
    const provision = worker.origin + "/__rpc/provision";
    const keyResult = z.object({ adminKey: z.string() });

    const { adminKey } = keyResult.parse(
      data((await request(provision, "POST", null, { id, plan: null })).result),
    );

    const { adminKey: otherKey } = keyResult.parse(
      data((await request(provision, "POST", null, { id: otherId, plan: null })).result),
    );

    const route = (hostname: string) => worker.origin + hostedPath(hostname, "/v1/guard-key");
    const input = { provider: "openrouter", apiKey };

    expect((await request(route(host), "PUT", otherKey, input)).status).toBe(401);
    expect((await request(route(otherHost), "PUT", adminKey, input)).status).toBe(401);
    expect((await request(route(TENANT_DOMAIN), "PUT", ADMIN_KEY, input)).status).toBe(404);

    const unsupported = await request(route(host), "PUT", adminKey, {
      ...input,
      provider: "unknown",
    });

    expect(unsupported.status).toBe(400);
    expect(JSON.stringify(unsupported.result).includes(apiKey)).toBe(false);
    expect(sealedRows(worker)).toHaveLength(0);

    const saved = await request(route(host), "PUT", adminKey, input);
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.result).includes(apiKey)).toBe(false);
    expect(data(saved.result)).toEqual({ configured: true, provider: input.provider });
    const rows = sealedRows(worker);
    expect(rows.length).toBe(1);
    expect(rows[0].includes(apiKey)).toBe(false);
    expect(rows[0].includes(root)).toBe(false);

    const boards = worker.origin + hostedPath(host, "/v1/boards");
    const created = await request(boards, "POST", adminKey, { name: "guard" });
    const board = CreatedBoard.parse(data(created.result));
    const settings = worker.origin + hostedPath(host, `/v1/b/${board.id}/settings`);
    const guard = { mode: "enforce", checks: ["injection"], onError: "allow" };

    // Enabling enforce checks availability without making an outbound model request.
    expect((await request(settings, "PATCH", board.owner.token, { guard })).status).toBe(200);
    expect((await request(route(host), "DELETE", otherKey)).status).toBe(401);
    expect(data((await request(route(host), "DELETE", adminKey)).result)).toEqual({
      configured: false,
    });
    expect(sealedRows(worker)).toHaveLength(0);
    const absent = await request(settings, "PATCH", board.owner.token, { guard });
    expect(absent.status).toBe(409);
    expect(absent.result.ok ? null : absent.result.error.reason).toBe("guard_model_missing");
  } finally {
    await worker.stop();
  }
}, 90_000);
