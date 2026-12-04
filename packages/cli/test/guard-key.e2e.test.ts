import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { z } from "zod";

import { Envelope } from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  type LocalWorker,
  hostedBoard,
  hostedToken,
  hostedUrl,
  platformCall,
  startLocalWorker,
  success,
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

test("the platform configures only one tenant's sealed guard key", async () => {
  const root = randomBytes(32).toString("base64url");
  const apiKey = randomBytes(32).toString("base64url");
  const worker = await startLocalWorker({ tenants: true, guardRoot: root });

  try {
    const id = "guardcase";
    const otherId = "guardpeer";
    const board = await hostedBoard(worker, id, "guard");

    success(await platformCall(worker, "provision", { id: otherId, plan: null }));

    const owner = await hostedToken(worker, id, board.id, "lead");
    const input = { provider: "openrouter", apiKey };

    // Hosted guard keys are set over the platform binding only.
    expect(
      (await request(hostedUrl(worker, id, "/guard-key"), "PUT", owner.token, input)).status,
    ).toBe(404);
    expect((await request(`${worker.origin}/v1/guard-key`, "PUT", ADMIN_KEY, input)).status).toBe(
      404,
    );

    const unsupported = await platformCall(worker, "setGuardKey", {
      id,
      ...input,
      provider: "unknown",
    });

    expect(unsupported.ok ? null : unsupported.error.reason).toBe("invalid_request");
    expect(JSON.stringify(unsupported).includes(apiKey)).toBe(false);
    expect(sealedRows(worker)).toHaveLength(0);

    const saved = await platformCall(worker, "setGuardKey", { id, ...input });
    expect(JSON.stringify(saved).includes(apiKey)).toBe(false);
    expect(success(saved)).toEqual({ configured: true, provider: input.provider });
    const rows = sealedRows(worker);
    expect(rows.length).toBe(1);
    expect(rows[0].includes(apiKey)).toBe(false);
    expect(rows[0].includes(root)).toBe(false);

    const settings = hostedUrl(worker, id, `/b/${board.id}/settings`);
    const guard = { mode: "enforce", checks: ["injection"], onError: "allow" };

    // Enabling enforce checks availability without making an outbound model request.
    expect((await request(settings, "PATCH", owner.token, { guard })).status).toBe(200);
    success(await platformCall(worker, "clearGuardKey", { id: otherId }));
    expect(sealedRows(worker)).toHaveLength(1);
    expect(success(await platformCall(worker, "clearGuardKey", { id }))).toEqual({
      configured: false,
    });
    expect(sealedRows(worker)).toHaveLength(0);
    const absent = await request(settings, "PATCH", owner.token, { guard });
    expect(absent.status).toBe(409);
    expect(absent.result.ok ? null : absent.result.error.reason).toBe("guard_model_missing");
  } finally {
    await worker.stop();
  }
}, 90_000);
