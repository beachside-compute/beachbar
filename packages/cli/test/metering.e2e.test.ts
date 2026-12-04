import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

import {
  Envelope,
  IDEMPOTENCY_HEADER,
  type SocketFrame,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
  parseFrame,
} from "@beachside-internal/beachbar-protocol";

import { hostedBoard, hostedToken, hostedUrl, startLocalWorker } from "./local-worker";

const McpReply = z.object({
  content: z.array(z.object({ text: z.string() })),
  isError: z.boolean().optional(),
});

function socketFrame(socket: WebSocket, accept: (frame: SocketFrame) => boolean) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error: Error | null): void => {
      clearTimeout(timeout);
      socket.removeEventListener("message", receive);

      if (error === null) resolve();
      else reject(error);
    };

    const receive = (ev: MessageEvent): void => {
      const text = z.string().safeParse(ev.data);
      const frame = text.success ? parseFrame(text.data) : null;

      if (frame !== null && accept(frame)) finish(null);
    };

    const timeout = setTimeout(
      () => finish(new Error("Timed out waiting for a board frame")),
      5000,
    );

    socket.addEventListener("message", receive);
  });
}

test("metering works through HTTP, MCP and an open WebSocket without charging the HTTP wait bridge twice", async () => {
  const worker = await startLocalWorker({ tenants: true });
  const client = new Client({ name: "beachbar-metering-test", version: "1.0.0" });
  const tenant = "metering01";
  let socket: WebSocket | undefined;
  let completed = false;

  try {
    const board = await hostedBoard(worker, tenant, "metering", {
      cycleAnchor: Date.now() - 1000,
      messages: 1,
      reads: 2,
      guardChecks: 0,
      retentionDays: null,
      boards: null,
    });

    const owner = await hostedToken(worker, tenant, board.id, "lead");
    const boardUrl = hostedUrl(worker, tenant, `/b/${board.id}`);
    const authorization = `Bearer ${owner.token}`;
    const headers = { Authorization: authorization };
    const wait = await fetch(boardUrl + "/inbox?wait=1", { headers });

    expect(wait.status).toBe(200);
    expect(await wait.json()).toMatchObject({ ok: true, data: { events: [] } });

    const wsUrl = new URL(boardUrl + "/ws?mode=all&peek=1");

    wsUrl.protocol = "ws:";
    socket = new WebSocket(wsUrl, [WS_PROTOCOL, WS_TOKEN_PREFIX + owner.token]);

    const marker = "charged event";

    await socketFrame(socket, (frame) => frame.type === "ready");

    // Both reads are spent (the wait and the socket's catch-up), so the post commits but the
    // open socket is told and closed instead of getting the event for free.
    const delivered = socketFrame(
      socket,
      (frame) => frame.type === "rate_limited" && frame.reason === "read_limit",
    );

    const write = (key: string) =>
      fetch(boardUrl + "/messages", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", [IDEMPOTENCY_HEADER]: key },
        body: JSON.stringify({ body: marker }),
      });

    const first = await write("one-post");

    expect(first.status).toBe(200);
    await first.body?.cancel();
    await delivered;

    const replay = await write("one-post");

    expect(replay.status).toBe(200);
    await replay.body?.cancel();

    const denied = await write("second-post");
    const deniedBody = Envelope.parse(await denied.json());

    expect(denied.status).toBe(429);
    expect(denied.headers.has("Retry-After")).toBe(true);
    expect(deniedBody).toMatchObject({ error: { code: "RATE_LIMITED", reason: "message_limit" } });

    const blockedSocket = await fetch(boardUrl + "/ws", {
      headers: { ...headers, Upgrade: "websocket", "X-Beachbar-Internal-Wait": "1" },
    });

    expect(blockedSocket.status).toBe(429);
    expect(await blockedSocket.json()).toMatchObject({ error: { reason: "read_limit" } });

    const grace = await fetch(boardUrl + "/inbox?peek=1", { headers });

    expect(grace.status).toBe(200);
    await grace.body?.cancel();

    await client.connect(
      new StreamableHTTPClientTransport(new URL(boardUrl + "/mcp"), { requestInit: { headers } }),
    );

    const blockedMcp = McpReply.parse(
      await client.callTool({ name: "board_inbox", arguments: {} }),
    );

    expect(blockedMcp.isError).toBe(true);
    expect(blockedMcp.content[0]?.text).toContain("read_limit");
    expect(blockedMcp.content[0]?.text).toContain("retry after");

    const separateGrace = McpReply.parse(
      await client.callTool({ name: "board_inbox", arguments: { sub: "mcp-reader" } }),
    );

    expect(separateGrace.isError).toBe(false);
    completed = true;
  } finally {
    socket?.close();
    await client.close();
    await worker.stop(
      completed
        ? () => {
            const path = worker.objectDatabases("BoardObject")[0];

            if (path === undefined) throw new Error("The test board had no SQLite storage.");

            const storage = new Database(path, { readwrite: true });

            try {
              expect(
                storage.query("SELECT messages, reads, guard_checks FROM usage_days").get(),
              ).toEqual({
                messages: 1,
                reads: 4,
                guard_checks: 0,
              });
            } finally {
              storage.close();
            }
          }
        : undefined,
    );
  }
}, 90_000);
