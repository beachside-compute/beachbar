import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { z } from "zod";

import {
  Channel,
  CreatedBoard,
  Envelope,
  MintedToken,
  Status,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
} from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  TENANT_DOMAIN,
  type LocalWorker,
  hostedPath,
  startLocalWorker,
} from "./local-worker";

const browserOrigin = "https://beachbar-ui.test";
const otherOrigin = "https://beachbar-ui.test.other.test";

interface Options {
  token?: string;
  method?: string;
  body?: z.core.util.JSONType;
  headers?: HeadersInit;
}

async function request(url: string, options: Options = {}): Promise<Response> {
  const headers = new Headers(options.headers);

  if (options.token !== undefined) headers.set("Authorization", `Bearer ${options.token}`);

  if (options.body !== undefined) headers.set("Content-Type", "application/json");

  return await fetch(url, {
    method: options.method ?? "GET",
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    headers,
  });
}

async function responseData(response: Response, status = 200) {
  expect(response.status).toBe(status);

  const body = Envelope.parse(await response.json());

  if (!body.ok) throw new Error(`Unexpected Beachbar error: ${body.error.reason}`);

  return body.data;
}

async function refusal(response: Response, status: number, reason: string): Promise<void> {
  expect(response.status).toBe(status);

  const body = Envelope.parse(await response.json());

  expect(body.ok ? null : body.error.reason).toBe(reason);
}

function rpc(worker: LocalWorker, method: string, body: z.core.util.JSONType): Promise<Response> {
  return request(`${worker.origin}/__rpc/${method}`, { method: "POST", body });
}

async function provision(worker: LocalWorker, id: string): Promise<string> {
  return z
    .object({ adminKey: z.string() })
    .parse(await responseData(await rpc(worker, "provision", { id, plan: null }))).adminKey;
}

function boardUrl(worker: LocalWorker, id: string, path: string): string {
  const host = `${id}.${TENANT_DOMAIN}`;

  return worker.origin + hostedPath(host, path);
}

async function socketStatus(url: string, origin: string, token: string): Promise<number> {
  const target = new URL(url);
  const socket = connect(Number(target.port), target.hostname);

  try {
    return await new Promise<number>((resolve, reject) => {
      let head = "";
      const timer = setTimeout(() => reject(new Error("WebSocket handshake did not settle")), 5000);

      socket.once("connect", () => {
        socket.write(
          [
            "GET " + target.pathname + target.search + " HTTP/1.1",
            "Host: " + target.host,
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: " + randomBytes(16).toString("base64"),
            "Sec-WebSocket-Protocol: " + WS_PROTOCOL + ", " + WS_TOKEN_PREFIX + token,
            "Origin: " + origin,
            "",
            "",
          ].join("\r\n"),
        );
      });
      socket.on("data", (chunk) => {
        head += chunk.toString();
        const line = /^HTTP\/1\.1 (\d{3}) [^\r]*\r\n/.exec(head);

        if (line === null) return;

        clearTimeout(timer);
        resolve(Number(line[1]));
      });
      socket.once("error", () => {
        clearTimeout(timer);
        reject(new Error("WebSocket handshake failed"));
      });
    });
  } finally {
    socket.destroy();
  }
}

test("private hosted mint issues bounded person tokens without allowing ordinary aliases", async () => {
  const worker = await startLocalWorker({ tenants: true });

  try {
    const id = "minttest";
    const other = "otherset";
    const admin = await provision(worker, id);
    const otherAdmin = await provision(worker, other);
    const boardIndex = boardUrl(worker, id, "/v1/boards");

    const create = (owner: string) =>
      request(boardIndex, { method: "POST", token: admin, body: { name: "example", owner } });

    await refusal(await create("person-reserved"), 400, "reserved_agent_name");

    const board = CreatedBoard.parse(await responseData(await create("ordinary-owner"), 201));
    const api = boardUrl(worker, id, `/v1/b/${board.id}`);
    const adminMint = `${boardIndex}/example/tokens`;

    const mint = {
      id,
      board: "example",
      agent: "member:stable-external-id",
      role: "observer",
      ttlSeconds: 120,
    };

    const hosted = MintedToken.parse(await responseData(await rpc(worker, "mintToken", mint)));

    expect(hosted.agent).toMatch(/^person-[0-9a-f]{40}$/);
    expect(hosted.role).toBe("observer");
    expect(hosted.expiresAt === null ? null : hosted.expiresAt - hosted.createdAt).toBe(120_000);

    const same = MintedToken.parse(
      await responseData(await rpc(worker, "mintToken", { ...mint, board: board.id })),
    );

    expect(same.agent).toBe(hosted.agent);
    expect(same.id === hosted.id).toBe(false);

    await refusal(
      await request(adminMint, { method: "POST", token: admin, body: { agent: hosted.agent } }),
      400,
      "reserved_agent_name",
    );
    await refusal(
      await request(`${api}/tokens`, {
        method: "POST",
        token: board.owner.token,
        body: { agent: hosted.agent },
      }),
      400,
      "reserved_agent_name",
    );
    await refusal(
      await request(`${api}/tokens/${hosted.id}/renew`, {
        method: "POST",
        token: board.owner.token,
        body: { ttlSeconds: null },
      }),
      409,
      "hosted_token_not_renewable",
    );
    await refusal(
      await request(adminMint, { method: "POST", token: otherAdmin, body: { agent: "recovery" } }),
      401,
      "admin_unauthorized",
    );
    await refusal(
      await rpc(worker, "mintToken", { ...mint, ttlSeconds: 3_601 }),
      200,
      "invalid_request",
    );
    await refusal(
      await rpc(worker, "mintToken", { ...mint, id: other, board: board.id }),
      200,
      "board_not_found",
    );

    const otherBoard = CreatedBoard.parse(
      await responseData(
        await request(boardUrl(worker, other, "/v1/boards"), {
          method: "POST",
          token: otherAdmin,
          body: { name: "example" },
        }),
        201,
      ),
    );

    await refusal(
      await request(boardUrl(worker, other, `/v1/b/${otherBoard.id}/status`), {
        token: hosted.token,
      }),
      401,
      "unauthorized",
    );

    await responseData(
      await request(`${api}/channels`, {
        method: "POST",
        token: board.owner.token,
        body: { name: "private", private: true },
      }),
    );

    const observed = z
      .array(Channel)
      .parse(await responseData(await request(`${api}/channels`, { token: hosted.token })));

    expect(observed.some(({ name }) => name === "private")).toBe(false);

    const owner = MintedToken.parse(
      await responseData(await rpc(worker, "mintToken", { ...mint, role: "owner" })),
    );

    const visible = z
      .array(Channel)
      .parse(await responseData(await request(`${api}/channels`, { token: owner.token })));

    expect(visible.some(({ name }) => name === "private")).toBe(true);

    await responseData(
      await request(`${boardIndex}/example/archive`, { method: "POST", token: admin }),
    );

    const archiveSession = MintedToken.parse(
      await responseData(await rpc(worker, "mintToken", { ...mint, role: "owner" })),
    );

    const archived = Status.parse(
      await responseData(await request(`${api}/status`, { token: archiveSession.token })),
    );

    expect(archived.board.archived).toBe(true);

    await responseData(await rpc(worker, "setStatus", { id, status: "suspended" }));
    await refusal(await rpc(worker, "mintToken", mint), 200, "tenant_not_found");
  } finally {
    await worker.stop();
  }
}, 90_000);

test("default recovery and exact board browser-origin checks preserve native clients", async () => {
  const worker = await startLocalWorker({ tenants: false, allowedOrigins: browserOrigin });

  try {
    const index = worker.origin + "/v1/boards";

    const created = CreatedBoard.parse(
      await responseData(
        await request(index, {
          method: "POST",
          token: ADMIN_KEY,
          body: { name: "recovery", owner: "person-default-allowed" },
        }),
        201,
      ),
    );

    await responseData(
      await request(`${index}/recovery/archive`, { method: "POST", token: ADMIN_KEY }),
    );

    const recovered = MintedToken.parse(
      await responseData(
        await request(`${index}/recovery/tokens`, {
          method: "POST",
          token: ADMIN_KEY,
          body: { agent: "person-recovery", ttlSeconds: null },
        }),
        201,
      ),
    );

    expect(recovered.role).toBe("owner");
    expect(recovered.expiresAt).toBe(null);

    const api = `${worker.origin}/v1/b/${created.id}`;
    const headers = { Origin: browserOrigin };

    const preflight = await request(`${api}/status`, {
      method: "OPTIONS",
      headers: {
        ...headers,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization, Beachbar-Sub",
      },
    });

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(preflight.headers.get("Vary")).toContain("Access-Control-Request-Method");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");

    const allowed = await request(`${api}/status`, { token: recovered.token, headers });

    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(allowed.headers.get("Vary")).toContain("Origin");
    expect(Status.parse(await responseData(allowed)).board.archived).toBe(true);

    const unauthenticated = await request(`${api}/status`, { headers });

    expect(unauthenticated.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    await refusal(unauthenticated, 401, "unauthorized");

    const blocked = await request(`${api}/status`, {
      token: recovered.token,
      headers: { Origin: otherOrigin },
    });

    expect(blocked.headers.get("Access-Control-Allow-Origin")).toBe(null);
    await refusal(blocked, 403, "origin_not_allowed");
    await refusal(
      await request(`${api}/status`, {
        method: "OPTIONS",
        headers: {
          ...headers,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "X-Unsupported",
        },
      }),
      403,
      "preflight_not_allowed",
    );

    const native = await request(`${api}/status`, { token: recovered.token });

    expect(native.headers.get("Access-Control-Allow-Origin")).toBe(null);
    await responseData(native);

    const sameOrigin = await request(api + "/status", {
      token: recovered.token,
      headers: { Origin: worker.origin },
    });

    expect(sameOrigin.headers.get("Access-Control-Allow-Origin")).toBe(worker.origin);
    await responseData(sameOrigin);

    expect(await socketStatus(api + "/ws?mode=all", browserOrigin, recovered.token)).toBe(101);
    expect(await socketStatus(api + "/ws?mode=all", otherOrigin, recovered.token)).toBe(403);
  } finally {
    await worker.stop();
  }
}, 90_000);
