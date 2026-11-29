import { expect, test } from "bun:test";
import { z } from "zod";

import {
  CreatedBoard,
  Envelope,
  MintedToken,
  Status,
  UsageReport,
} from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  TENANT_DOMAIN,
  type LocalWorker,
  hostedPath,
  startLocalWorker,
} from "./local-worker";

const AdminKey = z.object({ adminKey: z.string().min(24) });

async function request(
  worker: LocalWorker,
  host: string,
  path: string,
  key: string | null,
  options: RequestInit = {},
) {
  const headers = new Headers(options.headers);

  if (key !== null) headers.set("Authorization", `Bearer ${key}`);

  const response = await fetch(worker.origin + hostedPath(host, path), { ...options, headers });

  return { status: response.status, result: Envelope.parse(await response.json()) };
}

function jsonPost(data: z.core.util.JSONType, headers?: HeadersInit): RequestInit {
  const output = new Headers(headers);
  output.set("Content-Type", "application/json");

  return { method: "POST", headers: output, body: JSON.stringify(data) };
}

function success(result: z.infer<typeof Envelope>) {
  if (!result.ok) throw new Error(`Unexpected Beachbar error: ${result.error.reason}`);

  return result.data;
}

function reason(result: z.infer<typeof Envelope>): string | null {
  return result.ok ? null : result.error.reason;
}

async function control(worker: LocalWorker, method: string, body: z.core.util.JSONType) {
  const response = await fetch(`${worker.origin}/__rpc/${method}`, jsonPost(body));

  expect(response.status).toBe(200);

  return success(Envelope.parse(await response.json()));
}

async function report(worker: LocalWorker, host: string, key: string) {
  const response = await request(worker, host, "/v1/usage", key);

  expect(response.status).toBe(200);

  return UsageReport.parse(success(response.result));
}

async function deleteWithRetry(worker: LocalWorker, host: string, path: string, key: string) {
  const stopAt = Date.now() + 7000;

  for (;;) {
    const response = await request(worker, host, path, key, { method: "DELETE" });

    if (reason(response.result) !== "initialization_in_progress" || Date.now() >= stopAt) {
      return response;
    }

    await Bun.sleep(200);
  }
}

test("usage stays tenant-scoped and keeps exact daily totals through concurrent board deletion", async () => {
  const worker = await startLocalWorker({ tenants: true, defaultUsage: "off" });
  const tenant = "usagecase";
  const otherTenant = "othercase";
  const host = `${tenant}.${TENANT_DOMAIN}`;
  const otherHost = `${otherTenant}.${TENANT_DOMAIN}`;

  const plan = {
    messages: null,
    reads: null,
    guardChecks: 0,
    retentionDays: null,
    boards: 1,
    cycleAnchor: 0,
  };

  try {
    const { adminKey } = AdminKey.parse(await control(worker, "provision", { id: tenant, plan }));

    const { adminKey: otherKey } = AdminKey.parse(
      await control(worker, "provision", { id: otherTenant, plan: null }),
    );

    const contenders = await Promise.all(
      ["first", "second"].map((name) =>
        request(worker, host, "/v1/boards", adminKey, jsonPost({ name })),
      ),
    );

    const winner = contenders.find(({ status }) => status === 201);
    const blocked = contenders.find(({ status }) => status === 409);

    expect(winner !== undefined).toBe(true);
    expect(blocked === undefined ? null : reason(blocked.result)).toBe("board_limit");

    if (winner === undefined) throw new Error("A hosted board should have been created");

    const board = CreatedBoard.parse(success(winner.result));
    const boardPath = `/v1/b/${board.id}`;
    const ownerToken = board.owner.token;
    const post = jsonPost({ body: "Count this once" }, { "Idempotency-Key": crypto.randomUUID() });

    success((await request(worker, host, boardPath + "/messages", ownerToken, post)).result);
    success((await request(worker, host, boardPath + "/messages", ownerToken, post)).result);
    success((await request(worker, host, boardPath + "/messages", ownerToken)).result);

    const { token: workerToken } = MintedToken.parse(
      success(
        (
          await request(
            worker,
            host,
            boardPath + "/tokens",
            ownerToken,
            jsonPost({ agent: "agent", role: "worker", ttlSeconds: null }),
          )
        ).result,
      ),
    );

    const ownerStatus = Status.parse(
      success((await request(worker, host, boardPath + "/status", ownerToken)).result),
    );

    const workerStatus = Status.parse(
      success((await request(worker, host, boardPath + "/status", workerToken)).result),
    );

    expect(workerStatus.usage).toBeUndefined();

    for (const key of [null, ownerToken, otherKey, ADMIN_KEY]) {
      const denied = await request(worker, host, "/v1/usage", key);
      expect(denied.status).toBe(401);
      expect(reason(denied.result)).toBe("admin_unauthorized");
    }

    const usage = await report(worker, host, adminKey);
    const used = { messages: 1, reads: 1, guardChecks: 0 };
    expect(usage.counting).toBe(true);
    expect(usage.plan).toEqual(plan);
    expect(usage.totals).toEqual(used);
    expect(usage.boards).toEqual([
      { id: board.id, name: board.name, retired: false, totals: used, days: usage.days },
    ]);
    expect(usage.days).toHaveLength(1);
    expect(usage.days[0]).toMatchObject(used);
    expect(ownerStatus.usage).toEqual({
      period: usage.period,
      counting: true,
      totals: used,
      days: usage.days,
    });

    const inspected = z
      .object({ usage: UsageReport })
      .parse(await control(worker, "inspect", { id: tenant }));

    expect(inspected.usage).toEqual(usage);
    expect((await report(worker, otherHost, otherKey)).totals).toEqual({
      messages: 0,
      reads: 0,
      guardChecks: 0,
    });

    const local = await report(worker, TENANT_DOMAIN, ADMIN_KEY);
    expect(local.counting).toBe(false);
    expect(local.plan).toBeNull();

    const adminPath = `/v1/boards/${board.id}`;
    const archived = await request(worker, host, adminPath + "/archive", adminKey, jsonPost({}));
    expect(archived.status).toBe(200);

    const archivedLimit = await request(
      worker,
      host,
      "/v1/boards",
      adminKey,
      jsonPost({ name: "extra" }),
    );

    expect(reason(archivedLimit.result)).toBe("board_limit");

    const deletions = await Promise.all([
      deleteWithRetry(worker, host, adminPath, adminKey),
      deleteWithRetry(worker, host, adminPath, adminKey),
    ]);

    expect(deletions.some(({ status }) => status === 200)).toBe(true);

    for (const deletion of deletions) {
      if (deletion.status !== 200) expect(reason(deletion.result)).toBe("board_not_found");
    }

    const retry = await request(worker, host, adminPath, adminKey, { method: "DELETE" });
    expect(retry.status).toBe(404);
    const retained = await report(worker, host, adminKey);
    expect(retained).toEqual({ ...usage, boards: [{ ...usage.boards[0], retired: true }] });

    const deniedPost = await request(
      worker,
      host,
      boardPath + "/messages",
      ownerToken,
      jsonPost({ body: "After deletion" }),
    );

    expect(deniedPost.status).toBe(401);

    const newBoard = await request(
      worker,
      host,
      "/v1/boards",
      adminKey,
      jsonPost({ name: "extra" }),
    );

    expect(newBoard.status).toBe(201);
    expect((await report(worker, host, adminKey)).totals).toEqual(used);
  } finally {
    await worker.stop();
  }
}, 90_000);
