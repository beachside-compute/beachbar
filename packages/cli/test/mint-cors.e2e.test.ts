import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { z } from "zod";

import {
  Agent,
  Channel,
  CreatedBoard,
  Envelope,
  MintedToken,
  Status,
  TokenInfo,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
} from "@beachside-internal/beachbar-protocol";

import {
  ADMIN_KEY,
  hostedBoard,
  hostedToken,
  hostedUrl,
  platformCall,
  startLocalWorker,
  success,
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

const actor = (name: string, role: string) => ({ name, kind: "human", role });

test("the platform mints, lists and revokes hosted tokens, and people use the private proxy", async () => {
  const worker = await startLocalWorker({ tenants: true });

  try {
    const id = "minttest";
    const other = "otherset";
    const board = await hostedBoard(worker, id, "example");
    const otherBoard = await hostedBoard(worker, other, "example");
    const api = hostedUrl(worker, id, `/b/${board.id}`);

    const mint = {
      id,
      board: "example",
      agent: "worker-1",
      kind: "agent",
      role: "worker",
      ttlSeconds: 3600,
      sandboxId: "sbx_worker_1",
    };

    const sandbox = MintedToken.parse(success(await platformCall(worker, "mintToken", mint)));

    expect(sandbox.sandboxId).toBe("sbx_worker_1");
    expect(sandbox.expiresAt === null ? null : sandbox.expiresAt - sandbox.createdAt).toBe(
      3_600_000,
    );

    // The kind must match the name: people are u.<handle>, and agents can never be.
    for (const bad of [
      { ...mint, agent: "u.mallory" },
      { ...mint, kind: "human" },
      { ...mint, agent: "u.ann", kind: "human", ttlSeconds: 86_401 },
    ]) {
      const refused = await platformCall(worker, "mintToken", bad);

      expect(refused.ok ? null : refused.error.reason).toBe("invalid_request");
    }

    const person = await hostedToken(worker, id, board.id, "u.ann", "observer", 120);

    expect(person.agent).toBe("u.ann");
    await refusal(
      await request(`${api}/tokens`, {
        method: "POST",
        token: (await hostedToken(worker, id, board.id, "lead")).token,
        body: { agent: "u.ann" },
      }),
      400,
      "reserved_agent_name",
    );
    await refusal(
      await request(`${api}/tokens/${person.id}/renew`, {
        method: "POST",
        token: (await hostedToken(worker, id, board.id, "lead")).token,
        body: { ttlSeconds: null },
      }),
      409,
      "hosted_token_not_renewable",
    );
    await refusal(
      await request(hostedUrl(worker, other, `/b/${otherBoard.id}/status`), {
        token: person.token,
      }),
      401,
      "unauthorized",
    );

    const missing = await platformCall(worker, "mintToken", {
      ...mint,
      id: other,
      board: board.id,
    });

    expect(missing.ok ? null : missing.error.reason).toBe("board_not_found");

    // The private proxy runs commands as a verified person, with no token in the browser.
    const run = (command: z.core.util.JSONType, role = "owner", name = "u.ann") =>
      platformCall(
        worker,
        "run",
        { tenant: id, board: "example", actor: actor(name, role), command },
        "proxy",
      );

    success(await run({ op: "channel.create", name: "private", private: true, members: [] }));

    const owned = z.array(Channel).parse(success(await run({ op: "channel.list" })));

    expect(owned.some(({ name }) => name === "private")).toBe(true);

    const observed = z
      .array(Channel)
      .parse(success(await run({ op: "channel.list" }, "observer", "u.viewer")));

    expect(observed.some(({ name }) => name === "private")).toBe(false);

    const people = z.array(Agent).parse(success(await run({ op: "agents" })));

    expect(people.find(({ name }) => name === "u.ann")?.kind).toBe("human");

    // A board ID only resolves inside its own tenant.
    const wrongTenant = await platformCall(
      worker,
      "run",
      { tenant: other, board: board.id, actor: actor("u.ann", "owner"), command: { op: "status" } },
      "proxy",
    );

    expect(wrongTenant.ok ? null : wrongTenant.error.reason).toBe("unauthorized");

    const agentActor = await platformCall(
      worker,
      "run",
      {
        tenant: id,
        board: "example",
        actor: actor("worker-1", "owner"),
        command: { op: "status" },
      },
      "proxy",
    );

    expect(agentActor.ok ? null : agentActor.error.reason).toBe("invalid_request");

    // WebSockets go through the proxy and come back as the board's own socket.
    const target = new URL(
      `${worker.origin}/__proxy/ws?` +
        new URLSearchParams({
          tenant: id,
          board: board.id,
          actor: JSON.stringify(actor("u.ann", "owner")),
          mode: "all",
          peek: "1",
        }),
    );

    target.protocol = "ws:";

    const socket = new WebSocket(target, [WS_PROTOCOL]);

    try {
      const frames: string[] = [];

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("proxy socket sent no frame")), 5000);

        socket.addEventListener("message", (event) => {
          frames.push(z.string().parse(event.data));
          clearTimeout(timer);
          resolve();
        });
        socket.addEventListener("error", () => reject(new Error("proxy socket failed")));
      });

      expect(frames.length).toBeGreaterThan(0);

      // Revoking a token closes nothing of the person's, but takes the agent away at once.
      const listed = z
        .array(TokenInfo)
        .parse(success(await platformCall(worker, "listTokens", { id, board: "example" })));

      expect(listed.find(({ id: tokenId }) => tokenId === sandbox.id)?.sandboxId).toBe(
        "sbx_worker_1",
      );

      await request(`${api}/status`, { token: sandbox.token });

      const revoked = TokenInfo.parse(
        success(
          await platformCall(worker, "revokeToken", { id, board: board.id, tokenId: sandbox.id }),
        ),
      );

      expect(revoked.revokedAt).not.toBeNull();
      await refusal(await request(`${api}/status`, { token: sandbox.token }), 401, "unauthorized");

      const after = z.array(Agent).parse(success(await run({ op: "agents" })));

      expect(after.find(({ name }) => name === "worker-1")?.presence).toBe("away");
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      socket.close();
    }

    success(await platformCall(worker, "setStatus", { id, status: "suspended" }));

    const suspended = await platformCall(worker, "mintToken", mint);

    expect(suspended.ok ? null : suspended.error.reason).toBe("tenant_not_found");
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
