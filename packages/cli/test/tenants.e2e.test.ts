import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { z } from "zod";

import {
  BoardInfo,
  ListedBoard,
  CreatedBoard,
  Envelope,
  Plan,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
  parseFrame,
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

const tenantA = "tenantaa";
const tenantB = "tenantbb";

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

async function get(url: string, credential?: string) {
  const response = await fetch(url, {
    headers: credential === undefined ? {} : { Authorization: `Bearer ${credential}` },
  });

  return { status: response.status, result: Envelope.parse(await response.json()) };
}

async function createDefaultBoard(worker: LocalWorker, name: string) {
  const response = await fetch(`${worker.origin}/v1/boards`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });

  expect(response.status).toBe(201);

  return CreatedBoard.parse(success(Envelope.parse(await response.json())));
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

async function awaitStatus(url: string, token: string, expected: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const { status } = await get(url, token);

    if (status === expected || Date.now() >= deadline) {
      expect(status).toBe(expected);

      return;
    }

    await Bun.sleep(200);
  }
}

async function eraseTenant(worker: LocalWorker) {
  const deadline = Date.now() + 7000;

  for (;;) {
    const result = await platformCall(worker, "erase", { id: tenantA }, "operator");

    if (result.ok || result.error.reason !== "erase_in_progress" || Date.now() >= deadline) {
      return success(result);
    }

    await Bun.sleep(200);
  }
}

async function connectSocket(url: string, token: string) {
  const target = new URL(url);
  target.protocol = "ws:";

  const socket = new WebSocket(target, [WS_PROTOCOL, WS_TOKEN_PREFIX + token]);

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

async function awaitSocketShutdown(socket: WebSocket, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (socket.readyState === WebSocket.OPEN && Date.now() < deadline) await Bun.sleep(50);

  expect(socket.readyState).toBeGreaterThan(WebSocket.OPEN);
}

test("single-tenant Worker retains its default routing without initializing the tenant directory", async () => {
  const worker = await startLocalWorker({ tenants: false });

  try {
    const board = await createDefaultBoard(worker, "single");
    const index = await get(`${worker.origin}/v1/boards`, ADMIN_KEY);
    expect(index.status).toBe(200);
    expect(
      z
        .array(BoardInfo)
        .parse(success(index.result))
        .map(({ id }) => id),
    ).toEqual([board.id]);

    const hosted = await get(hostedUrl(worker, tenantA, `/b/${board.id}/status`), ADMIN_KEY);
    expect(hosted.status).toBe(401);
    refused(hosted.result, "unauthorized");
    refused(await platformCall(worker, "list", {}), "no_route");
    refused(await platformCall(worker, "provision", { id: tenantA, plan: null }), "no_route");
    expect(worker.objectDatabases("RegistryObject")).toHaveLength(1);
    expect(worker.objectDatabases("TenantDirectory")).toEqual([]);
  } finally {
    await worker.stop();
  }
}, 90_000);

test("hosted Worker isolates tenants by path and manages them over RPC only", async () => {
  const worker = await startLocalWorker({ tenants: true });

  try {
    const unknownBoard = "b_aaaaaaaaaaaaaaaaaaaa";

    const unprovisioned = await get(
      hostedUrl(worker, "unlisted1", `/b/${unknownBoard}/status`),
      "a-token-that-does-not-exist",
    );

    expect(unprovisioned.status).toBe(401);
    refused(unprovisioned.result, "unauthorized");
    expect(worker.objectDatabases("BoardObject")).toEqual([]);
    expect(worker.objectDatabases("RegistryObject")).toEqual([]);
    expect(
      worker.objectDatabases("TenantDirectory").some((path) => hasTable(path, "tenants")),
    ).toBe(false);

    // Provisioning is safe to repeat, so the platform can retry it in the background.
    const attempts = await Promise.all([
      platformCall(worker, "provision", { id: tenantA, plan: null }),
      platformCall(worker, "provision", { id: tenantA, plan: null }),
    ]);

    expect(attempts.some((result) => result.ok)).toBe(true);
    expect(
      TenantRecord.parse(
        success(await platformCall(worker, "provision", { id: tenantA, plan: null })),
      ).status,
    ).toBe("active");

    success(await platformCall(worker, "provision", { id: tenantB, plan: null }));

    const plan = {
      messages: 100,
      reads: 1000,
      guardChecks: 0,
      retentionDays: 15,
      boards: null,
      cycleAnchor: 0,
    };

    success(await platformCall(worker, "setPlan", { id: tenantB, plan }));

    const inspected = await platformCall(worker, "inspect", { id: tenantB });
    expect(z.object({ plan: Plan }).parse(success(inspected)).plan).toEqual(plan);
    refused(
      await platformCall(worker, "setPlan", { id: tenantB, plan: { ...plan, cycleAnchor: 1 } }),
      "plan_cycle_immutable",
    );

    refused(
      await platformCall(worker, "createBoard", { id: tenantA, name: "shared", owner: "worker" }),
      "invalid_request",
    );

    const boardA = BoardInfo.parse(
      success(
        await platformCall(worker, "createBoard", { id: tenantA, name: "shared", owner: "u.ann" }),
      ),
    );

    const calendar = z.object({ cycleAnchor: z.literal(0), plan: z.null() });

    expect(calendar.parse(success(await platformCall(worker, "inspect", { id: tenantA })))).toEqual(
      { cycleAnchor: 0, plan: null },
    );

    const extraA = BoardInfo.parse(
      success(
        await platformCall(worker, "createBoard", { id: tenantA, name: "extra", owner: "u.ann" }),
      ),
    );

    const boardB = BoardInfo.parse(
      success(
        await platformCall(worker, "createBoard", { id: tenantB, name: "shared", owner: "u.bo" }),
      ),
    );

    const defaultBoard = await createDefaultBoard(worker, "shared");

    expect(new Set([boardA.id, boardB.id, defaultBoard.id]).size).toBe(3);

    const listedA = z
      .array(ListedBoard)
      .parse(success(await platformCall(worker, "listBoards", { id: tenantA })));

    expect(listedA.map(({ id }) => id).sort()).toEqual([boardA.id, extraA.id].sort());
    expect(listedA[0]?.activity).toMatchObject({ tasks: { open: 0, taken: 0, done: 0 } });

    const tokenA = await hostedToken(worker, tenantA, "shared", "lead");
    const tokenB = await hostedToken(worker, tenantB, boardB.id, "lead");
    const urlA = hostedUrl(worker, tenantA, `/b/${boardA.id}`);
    const urlB = hostedUrl(worker, tenantB, `/b/${boardB.id}`);
    const defaultUrl = `${worker.origin}/v1/b/${defaultBoard.id}`;

    expect((await get(`${urlA}/status`, tokenA.token)).status).toBe(200);

    // Hosted tenants have no admin routes and never accept the default admin key.
    for (const path of ["/boards", "/usage", "/guard-key"]) {
      const denied = await get(hostedUrl(worker, tenantA, path), ADMIN_KEY);
      expect(denied.status).toBe(404);
      refused(denied.result, "no_route");
    }

    for (const [url, token] of [
      [urlB, tokenA.token],
      [urlA, tokenB.token],
      [defaultUrl, tokenA.token],
      [urlA, defaultBoard.owner.token],
      [hostedUrl(worker, tenantB, `/b/${boardA.id}`), tokenA.token],
      [`${worker.origin}/v1/b/${boardA.id}`, tokenA.token],
      // The default tenant is not reachable under the hosted path.
      [`${worker.origin}/v1/t/default/b/${defaultBoard.id}`, defaultBoard.owner.token],
    ] as const) {
      const denied = await get(`${url}/status`, token);
      expect(denied.status).toBe(401);
      refused(denied.result, "unauthorized");
    }

    // The public routes never honor the private proxy headers.
    const spoofed = await fetch(`${urlA}/status`, {
      headers: {
        "x-beachbar-proxy-tenant": tenantA,
        "x-beachbar-proxy-board": boardA.id,
        "x-beachbar-proxy-actor": JSON.stringify({ name: "u.ann", kind: "human", role: "owner" }),
        "x-beachbar-auth": JSON.stringify({
          actor: { name: "u.ann", role: "owner" },
          sub: null,
          client: "x",
        }),
      },
    });

    expect(spoofed.status).toBe(401);

    const boardFiles = worker.objectDatabases("BoardObject");
    const registryFiles = worker.objectDatabases("RegistryObject");
    expect(registryFiles).toHaveLength(3);
    expect(worker.objectDatabases("TenantDirectory")).toHaveLength(1);

    // Suspension closes open sockets right away and refuses requests within the cache window.
    const suspendedSocket = await connectSocket(`${urlA}/ws?mode=all&peek=1`, tokenA.token);

    try {
      success(await platformCall(worker, "setStatus", { id: tenantA, status: "suspended" }));
      await awaitSocketShutdown(suspendedSocket);
    } finally {
      suspendedSocket.close();
    }

    await awaitStatus(`${urlA}/status`, tokenA.token, 401, 31_000);
    refused(
      await platformCall(worker, "mintToken", {
        id: tenantA,
        board: boardA.id,
        agent: "lead",
        kind: "agent",
        role: "owner",
        ttlSeconds: 600,
      }),
      "tenant_not_found",
    );

    success(await platformCall(worker, "setStatus", { id: tenantA, status: "active" }));
    await awaitStatus(`${urlA}/status`, tokenA.token, 200, 3000);

    // Archive and delete go over RPC too.
    expect(
      BoardInfo.parse(
        success(await platformCall(worker, "archiveBoard", { id: tenantA, board: "extra" })),
      ).archivedAt,
    ).not.toBeNull();

    // A board newly created is protected by a short initialization lease; the platform retries.
    for (const deadline = Date.now() + 7000; ; await Bun.sleep(200)) {
      const deleted = await platformCall(worker, "deleteBoard", { id: tenantA, board: "extra" });

      if (deleted.ok || Date.now() >= deadline) {
        success(deleted);
        break;
      }

      refused(deleted, "initialization_in_progress");
    }

    expect(
      z
        .array(BoardInfo)
        .parse(success(await platformCall(worker, "listBoards", { id: tenantA })))
        .map(({ id }) => id),
    ).toEqual([boardA.id]);

    const socket = await connectSocket(`${urlA}/ws?mode=all&peek=1`, tokenA.token);

    try {
      await eraseTenant(worker);
      success(await platformCall(worker, "erase", { id: tenantA }, "operator"));
      await awaitSocketShutdown(socket);
    } finally {
      socket.close();
    }

    const tombstone = await platformCall(worker, "inspect", { id: tenantA });
    expect(TenantRecord.parse(success(tombstone)).status).toBe("deleted");
    expect((await platformCall(worker, "provision", { id: tenantA, plan: null })).ok).toBe(false);
    await awaitStatus(`${urlA}/status`, tokenA.token, 401, 31_000);
    expect((await get(`${urlB}/status`, tokenB.token)).status).toBe(200);
    expect((await get(`${defaultUrl}/status`, defaultBoard.owner.token)).status).toBe(200);

    const first = TenantPage.parse(success(await platformCall(worker, "list", { limit: 1 })));
    expect(first.tenants).toMatchObject([{ id: tenantA, status: "deleted" }]);
    expect(first.next).toBe(tenantA);

    const second = TenantPage.parse(
      success(await platformCall(worker, "list", { after: first.next, limit: 1 })),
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

    success(await platformCall(worker, "provision", { id: tenantA, plan }));

    const { initializeUntil } = z
      .object({ initializeUntil: z.number() })
      .parse(
        success(
          await platformCall(
            worker,
            "reserveBoard",
            { tenant: tenantA, id: "b_aaaaaaaaaaaaaaaaaaaa", name: "interrupted" },
            "registry",
          ),
        ),
      );

    expect(success(await platformCall(worker, "listBoards", { id: tenantA }))).toEqual([]);

    await Bun.sleep(Math.max(0, initializeUntil - Date.now()) + 50);

    const fresh = BoardInfo.parse(
      success(
        await platformCall(worker, "createBoard", {
          id: tenantA,
          name: "interrupted",
          owner: "u.ann",
        }),
      ),
    );

    expect(fresh.id).not.toBe("b_aaaaaaaaaaaaaaaaaaaa");

    const defaultIndex = await get(`${worker.origin}/v1/boards`, ADMIN_KEY);

    expect(defaultIndex.status).toBe(200);
    expect(success(defaultIndex.result)).toEqual([]);
  } finally {
    await worker.stop();
  }
}, 30_000);
