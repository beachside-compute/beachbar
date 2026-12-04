import { expect, test } from "bun:test";
import { z } from "zod";

import {
  BoardInfo,
  Envelope,
  MintedToken,
  Status,
  UsageReport,
} from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  type LocalWorker,
  hostedToken,
  hostedUrl,
  platformCall,
  startLocalWorker,
  success,
} from "./local-worker";

async function request(url: string, key: string | null, options: RequestInit = {}) {
  const headers = new Headers(options.headers);

  if (key !== null) headers.set("Authorization", `Bearer ${key}`);

  const response = await fetch(url, { ...options, headers });

  return { status: response.status, result: Envelope.parse(await response.json()) };
}

function jsonPost(data: z.core.util.JSONType, headers?: HeadersInit): RequestInit {
  const output = new Headers(headers);
  output.set("Content-Type", "application/json");

  return { method: "POST", headers: output, body: JSON.stringify(data) };
}

function reason(result: z.infer<typeof Envelope>): string | null {
  return result.ok ? null : result.error.reason;
}

async function report(worker: LocalWorker, id: string) {
  return UsageReport.parse(success(await platformCall(worker, "usage", { id })));
}

async function deleteWithRetry(worker: LocalWorker, id: string, board: string) {
  const stopAt = Date.now() + 7000;

  for (;;) {
    const result = await platformCall(worker, "deleteBoard", { id, board });

    if (reason(result) !== "initialization_in_progress" || Date.now() >= stopAt) return result;

    await Bun.sleep(200);
  }
}

test("usage stays tenant-scoped and keeps exact daily totals through concurrent board deletion", async () => {
  const worker = await startLocalWorker({ tenants: true, defaultUsage: "off" });
  const tenant = "usagecase";
  const otherTenant = "othercase";

  const plan = {
    messages: null,
    reads: null,
    guardChecks: 0,
    retentionDays: null,
    boards: 1,
    cycleAnchor: 0,
  };

  const create = (name: string) =>
    platformCall(worker, "createBoard", { id: tenant, name, owner: "u.owner" });

  try {
    success(await platformCall(worker, "provision", { id: tenant, plan }));
    success(await platformCall(worker, "provision", { id: otherTenant, plan: null }));

    const contenders = await Promise.all(["first", "second"].map(create));
    const winner = contenders.find((result) => result.ok);
    const blocked = contenders.find((result) => !result.ok);

    expect(winner !== undefined).toBe(true);
    expect(blocked === undefined ? null : reason(blocked)).toBe("board_limit");

    if (winner === undefined) throw new Error("A hosted board should have been created");

    const board = BoardInfo.parse(success(winner));
    const boardUrl = hostedUrl(worker, tenant, `/b/${board.id}`);
    const ownerToken = (await hostedToken(worker, tenant, board.id, "lead")).token;
    const post = jsonPost({ body: "Count this once" }, { "Idempotency-Key": crypto.randomUUID() });

    success((await request(boardUrl + "/messages", ownerToken, post)).result);
    success((await request(boardUrl + "/messages", ownerToken, post)).result);
    success((await request(boardUrl + "/messages", ownerToken)).result);

    const { token: workerToken } = MintedToken.parse(
      success(
        (
          await request(
            boardUrl + "/tokens",
            ownerToken,
            jsonPost({ agent: "agent", role: "worker", ttlSeconds: 3600 }),
          )
        ).result,
      ),
    );

    const ownerStatus = Status.parse(
      success((await request(boardUrl + "/status", ownerToken)).result),
    );

    const workerStatus = Status.parse(
      success((await request(boardUrl + "/status", workerToken)).result),
    );

    expect(workerStatus.usage).toBeUndefined();

    // Hosted usage is only on the private platform binding.
    for (const key of [null, ownerToken, ADMIN_KEY]) {
      const denied = await request(hostedUrl(worker, tenant, "/usage"), key);
      expect(denied.status).toBe(404);
    }

    const usage = await report(worker, tenant);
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
      .parse(success(await platformCall(worker, "inspect", { id: tenant })));

    expect(inspected.usage).toEqual(usage);
    expect((await report(worker, otherTenant)).totals).toEqual({
      messages: 0,
      reads: 0,
      guardChecks: 0,
    });

    const local = await request(`${worker.origin}/v1/usage`, ADMIN_KEY);
    expect(local.status).toBe(200);
    expect(UsageReport.parse(success(local.result)).counting).toBe(false);
    expect(UsageReport.parse(success(local.result)).plan).toBeNull();

    success(await platformCall(worker, "archiveBoard", { id: tenant, board: board.id }));
    expect(reason(await create("extra"))).toBe("board_limit");

    const deletions = await Promise.all([
      deleteWithRetry(worker, tenant, board.id),
      deleteWithRetry(worker, tenant, board.id),
    ]);

    expect(deletions.some((result) => result.ok)).toBe(true);

    for (const deletion of deletions) {
      if (!deletion.ok) expect(reason(deletion)).toBe("board_not_found");
    }

    expect(reason(await platformCall(worker, "deleteBoard", { id: tenant, board: board.id }))).toBe(
      "board_not_found",
    );

    const retained = await report(worker, tenant);
    expect(retained).toEqual({ ...usage, boards: [{ ...usage.boards[0], retired: true }] });

    const deniedPost = await request(
      boardUrl + "/messages",
      ownerToken,
      jsonPost({ body: "After deletion" }),
    );

    expect(deniedPost.status).toBe(401);
    expect((await create("extra")).ok).toBe(true);
    expect((await report(worker, tenant)).totals).toEqual(used);
  } finally {
    await worker.stop();
  }
}, 90_000);
