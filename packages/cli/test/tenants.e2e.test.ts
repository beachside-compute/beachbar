import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { z } from "zod";

import {
  BoardInfo,
  CreatedBoard,
  Envelope,
  Plan,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
  parseFrame,
} from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  HOST_ALIAS,
  TENANT_DOMAIN,
  type LocalWorker,
  hostedPath,
  startLocalWorker,
} from "./local-worker";

const tenantA = "tenantaa";
const tenantB = "tenantbb";
const hostA = `${tenantA}.${TENANT_DOMAIN}`;
const hostB = `${tenantB}.${TENANT_DOMAIN}`;

const AdminCredentials = z.object({ id: z.string(), adminKey: z.string().min(24) });

const TenantRecord = z.object({
  id: z.string(),
  status: z.enum(["provisioning", "active", "suspended", "deleted"]),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const TenantPage = z.object({
  tenants: z.array(TenantRecord),
  next: z.string().nullable(),
});

async function rpc(
  worker: LocalWorker,
  method: string,
  input: Record<string, z.core.util.JSONType>,
) {
  const response = await fetch(`${worker.origin}/__rpc/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });

  expect(response.status).toBe(200);

  return Envelope.parse(await response.json());
}

async function boardRequest(worker: LocalWorker, host: string, path: string, credential: string) {
  const response = await fetch(worker.origin + hostedPath(host, path), {
    headers: { Authorization: `Bearer ${credential}` },
  });

  return { status: response.status, result: Envelope.parse(await response.json()) };
}

async function createBoard(worker: LocalWorker, host: string, credential: string, name: string) {
  const response = await fetch(worker.origin + hostedPath(host, "/v1/boards"), {
    method: "POST",
    headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });

  expect(response.status).toBe(201);

  return CreatedBoard.parse(success(Envelope.parse(await response.json())));
}

function success(result: z.infer<typeof Envelope>) {
  if (!result.ok) throw new Error(`Unexpected Beachbar error: ${result.error.reason}`);

  return result.data;
}

function refused(result: z.infer<typeof Envelope>, reason: string) {
  expect(result.ok ? null : result.error.reason).toBe(reason);
}

function hasTable(path: string, table: string): boolean {
  if (!existsSync(path)) return false;

  // SQLite needs to open the WAL journal even when we only query the schema.
  const db = new Database(path, { readwrite: true });

  try {
    return (
      db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !== null
    );
  } finally {
    db.close();
  }
}

async function awaitHostStatus(worker: LocalWorker, expected: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const response = await fetch(worker.origin + hostedPath(hostA, "/health"));

    await response.body?.cancel();

    if (response.status === expected || Date.now() >= deadline) {
      expect(response.status).toBe(expected);

      return;
    }

    await Bun.sleep(200);
  }
}

async function eraseTenant(worker: LocalWorker) {
  const deadline = Date.now() + 7000;

  for (;;) {
    const result = await rpc(worker, "erase", { id: tenantA });

    if (result.ok || result.error.reason !== "erase_in_progress" || Date.now() >= deadline) {
      return success(result);
    }

    await Bun.sleep(200);
  }
}

async function connectSocket(worker: LocalWorker, board: z.infer<typeof CreatedBoard>) {
  const path = hostedPath(hostA, `/v1/b/${board.id}/ws?mode=all&peek=1`);
  const url = new URL(path, worker.origin);
  url.protocol = "ws:";

  const socket = new WebSocket(url, [WS_PROTOCOL, WS_TOKEN_PREFIX + board.owner.token]);

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Tenant WebSocket did not send a frame")),
        5000,
      );

      socket.addEventListener(
        "message",
        (event) => {
          clearTimeout(timeout);
          const text = z.string().safeParse(event.data);
          const frame = text.success ? parseFrame(text.data) : null;

          if (frame?.type === "ready" || frame?.type === "events") resolve();
          else reject(new Error("Unexpected initial tenant WebSocket frame"));
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timeout);
          reject(new Error("Tenant WebSocket upgrade failed"));
        },
        { once: true },
      );
    });

    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function awaitSocketShutdown(socket: WebSocket): Promise<void> {
  const deadline = Date.now() + 5000;

  while (socket.readyState === WebSocket.OPEN && Date.now() < deadline) await Bun.sleep(50);

  expect(socket.readyState).toBeGreaterThan(WebSocket.OPEN);
}

test("single-tenant Worker retains its default routing without initializing the tenant directory", async () => {
  const worker = await startLocalWorker({ tenants: false });

  try {
    const board = await createBoard(worker, TENANT_DOMAIN, ADMIN_KEY, "single");
    const index = await boardRequest(worker, hostA, "/v1/boards", ADMIN_KEY);
    expect(index.status).toBe(200);
    expect(
      z
        .array(BoardInfo)
        .parse(success(index.result))
        .map(({ id }) => id),
    ).toEqual([board.id]);

    const path = await boardRequest(worker, TENANT_DOMAIN, "/v1/platform/list", ADMIN_KEY);
    expect(path.status).toBe(404);
    refused(path.result, "no_route");
    refused(await rpc(worker, "list", {}), "no_route");
    refused(await rpc(worker, "provision", { id: tenantA, plan: null }), "no_route");
    expect(worker.objectDatabases("RegistryObject")).toHaveLength(1);
    expect(worker.objectDatabases("TenantDirectory")).toEqual([]);
  } finally {
    await worker.stop();
  }
}, 90_000);

test("hosted Worker isolates tenants and enforces the platform lifecycle", async () => {
  const worker = await startLocalWorker({ tenants: true });

  try {
    const unknown = `unlisted.${TENANT_DOMAIN}`;
    const unprovisioned = await boardRequest(worker, unknown, "/v1/boards", ADMIN_KEY);
    expect(unprovisioned.status).toBe(401);
    refused(unprovisioned.result, "unauthorized");
    expect(worker.objectDatabases("BoardObject")).toEqual([]);
    expect(worker.objectDatabases("RegistryObject")).toEqual([]);
    expect(
      worker.objectDatabases("TenantDirectory").some((path) => hasTable(path, "tenants")),
    ).toBe(false);

    const attempts = await Promise.all([
      rpc(worker, "provision", { id: tenantA, plan: null }),
      rpc(worker, "provision", { id: tenantA, plan: null }),
    ]);

    const keys = attempts.flatMap((result) =>
      result.ok ? [AdminCredentials.parse(result.data)] : [],
    );

    expect(keys.length).toBe(1);
    const [{ id, adminKey: keyA }] = keys;
    expect(id).toBe(tenantA);

    const keyB = AdminCredentials.parse(
      success(await rpc(worker, "provision", { id: tenantB, plan: null })),
    ).adminKey;

    const plan = {
      messages: 100,
      reads: 1000,
      guardChecks: 0,
      retentionDays: 15,
      boards: null,
      cycleAnchor: 0,
    };

    success(await rpc(worker, "setPlan", { id: tenantB, plan }));

    const inspected = await rpc(worker, "inspect", { id: tenantB });
    expect(z.object({ plan: Plan }).parse(success(inspected)).plan).toEqual(plan);
    refused(
      await rpc(worker, "setPlan", { id: tenantB, plan: { ...plan, cycleAnchor: 1 } }),
      "plan_cycle_immutable",
    );

    const boardA = await createBoard(worker, hostA, keyA, "shared");
    const calendar = z.object({ cycleAnchor: z.literal(0), plan: z.null() });

    expect(calendar.parse(success(await rpc(worker, "inspect", { id: tenantA })))).toEqual({
      cycleAnchor: 0,
      plan: null,
    });

    const extraA = await createBoard(worker, hostA, keyA, "extra");
    const boardB = await createBoard(worker, hostB, keyB, "shared");
    const defaultBoard = await createBoard(worker, HOST_ALIAS, ADMIN_KEY, "shared");

    expect(new Set([boardA.id, boardB.id, defaultBoard.id]).size).toBe(3);

    for (const [host, key] of [
      [hostA, keyB],
      [hostB, keyA],
      [TENANT_DOMAIN, keyA],
      [TENANT_DOMAIN, keyB],
      [hostA, ADMIN_KEY],
      [hostB, ADMIN_KEY],
    ]) {
      const denied = await boardRequest(worker, host, "/v1/boards", key);
      expect(denied.status).toBe(401);
      refused(denied.result, "admin_unauthorized");
    }

    for (const [host, board, token] of [
      [hostB, boardB, boardA.owner.token],
      [hostA, boardA, boardB.owner.token],
      [TENANT_DOMAIN, defaultBoard, boardA.owner.token],
      [hostA, boardA, defaultBoard.owner.token],
    ] as const) {
      const denied = await boardRequest(worker, host, `/v1/b/${board.id}/status`, token);
      expect(denied.status).toBe(401);
      refused(denied.result, "unauthorized");
    }

    const boardFiles = worker.objectDatabases("BoardObject");
    const registryFiles = worker.objectDatabases("RegistryObject");
    expect(boardFiles).toHaveLength(4);
    expect(registryFiles).toHaveLength(3);
    expect(worker.objectDatabases("TenantDirectory")).toHaveLength(1);

    for (const host of [hostB, TENANT_DOMAIN]) {
      const replay = await boardRequest(
        worker,
        host,
        `/v1/b/${boardA.id}/status`,
        boardA.owner.token,
      );

      expect(replay.status).toBe(401);
      refused(replay.result, "unauthorized");
    }

    expect(worker.objectDatabases("RegistryObject")).toEqual(registryFiles);

    // Known tenants may look up a never-initialized board. Capture the files after those probes.
    const beforeUnknown = worker.objectDatabases("BoardObject");
    const badHost = await boardRequest(worker, unknown, "/v1/boards", keyA);
    expect(badHost.status).toBe(401);
    refused(badHost.result, "unauthorized");

    const badBoard = await boardRequest(
      worker,
      unknown,
      `/v1/b/${boardA.id}/status`,
      boardA.owner.token,
    );

    expect(badBoard.status).toBe(401);
    refused(badBoard.result, "unauthorized");
    expect(worker.objectDatabases("BoardObject")).toEqual(beforeUnknown);
    expect(worker.objectDatabases("RegistryObject")).toEqual(registryFiles);

    await awaitHostStatus(worker, 200, 0);
    success(await rpc(worker, "setStatus", { id: tenantA, status: "suspended" }));
    await awaitHostStatus(worker, 401, 31_000);

    const suspended = await boardRequest(
      worker,
      hostA,
      `/v1/b/${boardA.id}/status`,
      boardA.owner.token,
    );

    expect(suspended.status).toBe(401);
    refused(suspended.result, "unauthorized");

    success(await rpc(worker, "setStatus", { id: tenantA, status: "active" }));
    await awaitHostStatus(worker, 200, 3000);

    const rotated = AdminCredentials.parse(
      success(await rpc(worker, "rotateAdminKey", { id: tenantA })),
    );

    expect(rotated.id).toBe(tenantA);
    expect((await boardRequest(worker, hostA, "/v1/boards", keyA)).status).toBe(401);
    const afterRotation = await boardRequest(worker, hostA, "/v1/boards", rotated.adminKey);
    expect(
      z
        .array(BoardInfo)
        .parse(success(afterRotation.result))
        .map(({ id }) => id)
        .sort(),
    ).toEqual([boardA.id, extraA.id].sort());

    const socket = await connectSocket(worker, boardA);

    try {
      await eraseTenant(worker);
      success(await rpc(worker, "erase", { id: tenantA }));
      await awaitSocketShutdown(socket);
    } finally {
      socket.close();
    }

    const tombstone = await rpc(worker, "inspect", { id: tenantA });
    expect(TenantRecord.parse(success(tombstone)).status).toBe("deleted");
    expect((await rpc(worker, "provision", { id: tenantA, plan: null })).ok).toBe(false);
    await awaitHostStatus(worker, 401, 31_000);

    const erased = await boardRequest(
      worker,
      hostA,
      `/v1/b/${boardA.id}/status`,
      boardA.owner.token,
    );

    expect(erased.status).toBe(401);
    refused(erased.result, "unauthorized");
    expect(
      (await boardRequest(worker, hostB, `/v1/b/${boardB.id}/status`, boardB.owner.token)).status,
    ).toBe(200);
    expect(
      (
        await boardRequest(
          worker,
          TENANT_DOMAIN,
          `/v1/b/${defaultBoard.id}/status`,
          defaultBoard.owner.token,
        )
      ).status,
    ).toBe(200);

    const first = TenantPage.parse(success(await rpc(worker, "list", { limit: 1 })));
    expect(first.tenants).toMatchObject([{ id: tenantA, status: "deleted" }]);
    expect(first.next).toBe(tenantA);

    const second = TenantPage.parse(
      success(await rpc(worker, "list", { after: first.next, limit: 1 })),
    );

    expect(second.tenants).toMatchObject([{ id: tenantB, status: "active" }]);
    expect(second.next).toBeNull();

    await worker.stop(() => {
      expect(boardFiles.filter((path) => hasTable(path, "meta"))).toHaveLength(2);
      expect(registryFiles.filter((path) => hasTable(path, "tenant"))).toHaveLength(1);
    });
  } finally {
    await worker.stop();
  }
}, 160_000);

test("an expired hosted reservation releases its name and board slot on retry", async () => {
  const worker = await startLocalWorker({ tenants: true });

  try {
    const plan = {
      messages: null,
      reads: null,
      guardChecks: 0,
      retentionDays: null,
      boards: 1,
      cycleAnchor: 0,
    };

    const { adminKey } = AdminCredentials.parse(
      success(await rpc(worker, "provision", { id: tenantA, plan })),
    );

    const { initializeUntil } = z.object({ initializeUntil: z.number() }).parse(
      success(
        await rpc(worker, "reserveBoard", {
          tenant: tenantA,
          id: "b_aaaaaaaaaaaaaaaaaaaa",
          name: "interrupted",
        }),
      ),
    );

    const live = await boardRequest(worker, hostA, "/v1/boards", adminKey);
    expect(success(live.result)).toEqual([]);

    await Bun.sleep(Math.max(0, initializeUntil - Date.now()) + 50);

    const fresh = await createBoard(worker, hostA, adminKey, "interrupted");
    expect(fresh.id).not.toBe("b_aaaaaaaaaaaaaaaaaaaa");

    const alias = await fetch(worker.origin + "/v1/boards", {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });

    expect(alias.status).toBe(200);
    expect(success(Envelope.parse(await alias.json()))).toEqual([]);
  } finally {
    await worker.stop();
  }
}, 30_000);
