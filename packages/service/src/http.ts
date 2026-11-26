import { z } from "zod";

import {
  BoardCommand,
  BoardError,
  BoardName,
  Envelope,
  ErrorBody,
  GuardSettings,
  type GuardSettingsPatch,
  HTTP_STATUS,
  IDEMPOTENCY_HEADER,
  type Inbox,
  MAX_HTTP_WAIT_SECONDS,
  SUB_HEADER,
  SubName,
  parseFrame,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
  AgentName,
  type BoardEvent,
} from "@beachside-internal/beachbar-protocol";

import { AUTH_HEADER, type BoardObject, PROTOCOL_HEADER, type Result } from "./board-object";
import { type ContentGuard, guardFromEnv } from "./content-guard";
import type { AuthInput, Json } from "./core/board";
import { hashSecret, randomId, secretsEqual } from "./core/crypto";
import { type Env, boardObjectName, registryObjectName } from "./env";
import { handleMcp } from "./mcp";
import type { RegistryObject } from "./registry-object";
import { SERVICE_VERSION } from "./version";

const BOARD_ID = /^b_[a-z2-7]{20}$/;

const Fields = z.record(z.string(), z.json());

type Fields = z.infer<typeof Fields>;

const CreateBoard = z.object({
  name: BoardName,
  owner: AgentName.default("owner"),
});

export interface BoardRequest {
  stub: DurableObjectStub<BoardObject>;
  auth: AuthInput;
  guard: ContentGuard;
}

export function json(result: Result<Json> | { ok: true; data: Json }, status = 200): Response {
  return Response.json(result, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export function errorResponse(error: ErrorBody, headers: HeadersInit = {}): Response {
  return Response.json(
    { ok: false, error },
    { status: HTTP_STATUS[error.code], headers: { "Cache-Control": "no-store", ...headers } },
  );
}

function fromResult(result: Result<Json>): Response {
  return result.ok ? json(result) : errorResponse(result.error);
}

function invalid(message: string): BoardError {
  return new BoardError("INVALID", "invalid_request", message);
}

const unauthorized = (): BoardError =>
  new BoardError("UNAUTHORIZED", "unauthorized", "The token is not valid for this board.", [
    "check BEACHBAR_URL and BEACHBAR_TOKEN, or ask the board owner for a new token",
  ]);

function bearer(request: Request): string | null {
  const header = request.headers.get("Authorization");

  if (header !== null && header.startsWith("Bearer ")) return header.slice(7).trim();

  for (const offered of (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",")) {
    const value = offered.trim();

    if (value.startsWith(WS_TOKEN_PREFIX)) return value.slice(WS_TOKEN_PREFIX.length);
  }

  return null;
}

function authFor(request: Request): AuthInput {
  const token = bearer(request);

  if (token === null || token.length < 16) throw unauthorized();

  // Browser-style WebSocket clients cannot set headers, so a sub-name may also come as `?sub=`.
  const subHeader = request.headers.get(SUB_HEADER) ?? new URL(request.url).searchParams.get("sub");
  let sub: string | null = null;

  if (subHeader !== null && subHeader !== "") {
    const parsed = SubName.safeParse(subHeader);

    if (!parsed.success)
      throw invalid(`${SUB_HEADER}: ${parsed.error.issues[0]?.message ?? "invalid"}`);

    sub = parsed.data;
  }

  return {
    tokenHash: hashSecret(token),
    sub,
    client: request.headers.get("CF-Connecting-IP") ?? "local",
  };
}

/** Largest request body the Worker reads: room for a 16 KB message as JSON, and a small MCP batch. */
export const MAX_REQUEST_BYTES = 64 * 1024;

/** Reads a body up to MAX_REQUEST_BYTES, refusing a larger one before it is all in memory. */
export async function readBody(request: Request): Promise<string> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");

  if (declared > MAX_REQUEST_BYTES) throw tooLarge();

  if (request.body === null) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;

    size += value.byteLength;

    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
}

function tooLarge(): BoardError {
  return new BoardError(
    "INVALID",
    "body_too_large",
    `The request body is larger than ${MAX_REQUEST_BYTES} bytes.`,
    ["send long text in several messages"],
  );
}

/** Checks the token on the board before the Worker reads a body, so a bad token costs no parsing. */
export async function requireAuth(board: BoardRequest): Promise<void> {
  const result = Envelope.parse(JSON.parse(await board.stub.verify(board.auth)));

  if (!result.ok)
    throw new BoardError(
      result.error.code,
      result.error.reason,
      result.error.message,
      result.error.next,
    );
}

async function readFields(request: Request): Promise<Fields> {
  if (request.method === "GET" || request.method === "DELETE") return {};

  const text = await readBody(request);

  if (text.trim() === "") return {};

  try {
    return Fields.parse(JSON.parse(text));
  } catch {
    throw invalid("The request body must be a JSON object.");
  }
}

function numberParam(url: URL, name: string, fallback: number): number {
  const value = url.searchParams.get(name);

  if (value === null || value === "") return fallback;

  const parsed = Number(value);

  if (!Number.isFinite(parsed)) throw invalid(`${name} must be a number`);

  return parsed;
}

function nullableParam(url: URL, name: string): string | null {
  const value = url.searchParams.get(name);

  return value === null || value === "" ? null : value;
}

function positiveIntegerParam(url: URL, name: string): number | null {
  const value = url.searchParams.get(name);

  if (value === null) return null;

  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw invalid(`${name} must be a positive integer`);
  }

  return Number(value);
}

function field(fields: Fields, name: string): z.core.util.JSONType | null {
  return fields[name] ?? null;
}

/** Maps a REST route on one board to the command the board runs. */
function commandFor(
  method: string,
  path: string[],
  url: URL,
  fields: Fields,
  request: Request,
): z.core.util.JSONType | null {
  const route = `${method} ${path.join("/")}`;
  const key = request.headers.get(IDEMPOTENCY_HEADER);
  const limit = numberParam(url, "limit", 50);

  switch (route) {
    case "GET status":
      return { op: "status" };
    case "POST status":
      return { op: "status.set", text: field(fields, "text") };
    case "GET inbox":
      return { op: "inbox", peek: url.searchParams.get("peek") === "1", limit };
    case "GET messages": {
      const thread = nullableParam(url, "thread");

      return {
        op: "read",
        channel: nullableParam(url, "channel"),
        thread: thread === null ? null : Number(thread),
        limit,
      };
    }

    case "GET agent-messages": {
      const author = url.searchParams.get("author");

      if (!author?.trim()) throw invalid("author is required");

      return {
        op: "agent.messages",
        author,
        before: positiveIntegerParam(url, "before"),
        limit,
      };
    }

    case "GET search":
      return { op: "search", query: url.searchParams.get("q") ?? "", limit };
    case "POST messages":
      return {
        op: "post",
        channel: field(fields, "channel"),
        replyTo: field(fields, "replyTo"),
        kind: field(fields, "kind") ?? "note",
        body: field(fields, "body"),
        idempotencyKey: key,
      };
    case "POST dm":
      return {
        op: "dm",
        to: field(fields, "to"),
        body: field(fields, "body"),
        idempotencyKey: key,
      };
    case "GET tasks":
      return {
        op: "task.list",
        state: url.searchParams.get("state") ?? "open",
        channel: nullableParam(url, "channel"),
        limit,
      };
    case "POST tasks":
      return {
        op: "task.add",
        channel: field(fields, "channel"),
        body: field(fields, "body"),
        assignee: field(fields, "assignee"),
        idempotencyKey: key,
      };
    case "POST tasks/take":
      return { op: "task.take", id: field(fields, "id"), channel: field(fields, "channel") };
    case "GET agents":
      return { op: "agents" };
    case "GET channels":
      return { op: "channel.list" };
    case "POST channels":
      return {
        op: "channel.create",
        name: field(fields, "name"),
        private: field(fields, "private") ?? false,
        members: field(fields, "members") ?? [],
      };
    case "GET tokens":
      return { op: "token.list" };
    case "POST tokens":
      return {
        op: "token.mint",
        agent: field(fields, "agent"),
        role: field(fields, "role") ?? "worker",
        ttlSeconds: "ttlSeconds" in fields ? field(fields, "ttlSeconds") : 7 * 86_400,
      };
    case "GET settings":
      return { op: "settings.get" };
    case "PATCH settings":
      return {
        op: "settings.set",
        staleMinutes: field(fields, "staleMinutes"),
        workerTasks: field(fields, "workerTasks"),
        guard: field(fields, "guard"),
      };
    case "GET export":
      return { op: "export" };
  }

  const [resource, id, action, extra] = path;

  if (resource === "messages" && id !== undefined && action === undefined && method === "DELETE") {
    return { op: "message.delete", id: Number(id) };
  }

  if (resource === "tasks" && id !== undefined && method === "POST" && extra === undefined) {
    const task = Number(id);

    switch (action) {
      case "done":
        return { op: "task.done", id: task, note: field(fields, "note") };
      case "release":
        return { op: "task.release", id: task, note: field(fields, "note") };
      case "assign":
        return { op: "task.assign", id: task, agent: field(fields, "agent") };
      case "reopen":
        return { op: "task.reopen", id: task };
    }
  }

  if (resource === "channels" && id !== undefined && action === "members") {
    if (method === "POST" && extra === undefined) {
      return { op: "channel.grant", name: id, agent: field(fields, "agent") };
    }

    if (method === "DELETE" && extra !== undefined) {
      return { op: "channel.revoke", name: id, agent: extra };
    }
  }

  if (resource === "tokens" && id !== undefined) {
    if (method === "DELETE" && action === undefined) return { op: "token.revoke", id };

    if (method === "POST" && action === "renew") {
      return {
        op: "token.renew",
        id,
        ttlSeconds: "ttlSeconds" in fields ? field(fields, "ttlSeconds") : 7 * 86_400,
      };
    }
  }

  return null;
}

export function decodeCommand(input: z.core.util.JSONType): BoardCommand {
  const parsed = BoardCommand.safeParse(input);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;

    throw invalid(`${where}${issue?.message ?? "invalid request"}`);
  }

  return parsed.data;
}

/**
 * Holds an HTTP request open while the board waits on a hibernating WebSocket. The board object
 * can hibernate; the Worker request costs almost no CPU while it waits.
 */
/** Why a wait's socket closed early, or null for a normal close. */
export function closeError(code: number): BoardError | null {
  if (code === 1000 || code === 1005) return null;

  if (code === 4001)
    return new BoardError("UNAUTHORIZED", "token_revoked", "The token was revoked.");

  return new BoardError(
    "UNAVAILABLE",
    "socket_closed",
    `The board closed the wait (code ${code}).`,
    ["retry the wait"],
  );
}

export async function bridgeWait(
  board: BoardRequest,
  params: URLSearchParams,
  seconds: number,
): Promise<BoardEvent[]> {
  params.set("once", "1");

  const response = await board.stub.fetch(`https://board.internal/ws?${params.toString()}`, {
    headers: { Upgrade: "websocket", [AUTH_HEADER]: JSON.stringify(board.auth) },
  });

  const socket = response.webSocket;

  if (socket === null) {
    const body = z
      .object({ ok: z.literal(false), error: z.json() })
      .safeParse(await response.json().catch(() => null));

    throw new BoardError(
      response.status === 401 ? "UNAUTHORIZED" : "UNAVAILABLE",
      response.status === 401 ? "unauthorized" : "wait_failed",
      body.success ? "The board refused the wait." : "The board could not start a wait.",
    );
  }

  socket.accept();

  return await new Promise<BoardEvent[]>((resolve, reject) => {
    let settled = false;

    const finish = (events: BoardEvent[], error: BoardError | null = null): void => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

      try {
        socket.close(1000, "done");
      } catch {
        // Already closed by the board.
      }

      if (error === null) resolve(events);
      else reject(error);
    };

    const timer = setTimeout(() => finish([]), seconds * 1000);

    socket.addEventListener("message", (event) => {
      const data = event.data;

      if (data instanceof ArrayBuffer || data === "") return;

      const frame = parseFrame(String(data));

      if (frame?.type === "events") finish(frame.events);
      else if (frame?.type === "closing")
        finish([], new BoardError("UNAUTHORIZED", "token_revoked", frame.reason));
    });
    socket.addEventListener("close", (event) => finish([], closeError(event.code)));
  });
}

const GuardReply = z.object({ guard: z.object({ text: z.string(), guard: GuardSettings }) });

/** Runs a command on the board, checking its text with the content guard first when asked to. */
/**
 * `enforce` without a model would keep every post the patterns cannot judge (onError allow), so
 * it is refused unless only `secret` is checked or unchecked posts are blocked.
 */
function requireGuardModel(board: BoardRequest, patch: GuardSettingsPatch): void {
  if (patch.mode !== "enforce" || board.guard.hasModel || patch.onError === "block") return;

  if (patch.checks !== null && patch.checks.every((check) => check === "secret")) return;

  throw new BoardError(
    "CONFLICT",
    "guard_model_missing",
    "This deployment has no guard model, so enforce could only check for credentials.",
    [
      "set TYPESAFE_API_KEY or OPENROUTER_API_KEY on the Worker",
      "beachbar board guard enforce --checks secret",
      "beachbar board guard enforce --on-error block",
    ],
  );
}

export async function runCommand(
  board: BoardRequest,
  command: BoardCommand,
): Promise<Result<z.core.util.JSONType>> {
  if (command.op === "settings.set" && command.guard !== null)
    requireGuardModel(board, command.guard);

  const initial = JSON.parse(await board.stub.run(board.auth, command));
  const asked = GuardReply.safeParse(initial);

  if (!asked.success) return Envelope.parse(initial);

  const verdict = await board.guard.check(asked.data.guard.text, asked.data.guard.guard.checks);

  return Envelope.parse(JSON.parse(await board.stub.run(board.auth, command, verdict)));
}

async function handleBoard(
  request: Request,
  env: Env,
  boardId: string,
  path: string[],
): Promise<Response> {
  if (!BOARD_ID.test(boardId)) throw unauthorized();

  const url = new URL(request.url);

  const board: BoardRequest = {
    stub: env.BOARD.get(env.BOARD.idFromName(boardObjectName(boardId))),
    auth: authFor(request),
    guard: guardFromEnv(env),
  };

  if (path.length === 1 && path[0] === "mcp") return await handleMcp(request, env, board);

  if (path.length === 1 && path[0] === "ws" && request.method === "GET") {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      throw invalid("Use a WebSocket upgrade for /ws.");
    }

    const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
      .split(",")
      .map((value) => value.trim());

    const headers = new Headers({
      Upgrade: "websocket",
      [AUTH_HEADER]: JSON.stringify(board.auth),
    });

    if (offered.includes(WS_PROTOCOL)) headers.set(PROTOCOL_HEADER, "1");

    return await board.stub.fetch(`https://board.internal/ws${url.search}`, { headers });
  }

  if (request.method !== "GET" && request.method !== "DELETE") await requireAuth(board);

  const fields = await readFields(request);
  const raw = commandFor(request.method, path, url, fields, request);

  if (raw === null) {
    throw new BoardError("NOT_FOUND", "no_route", `No route ${request.method} ${url.pathname}.`);
  }

  const command = decodeCommand(raw);
  const result = await runCommand(board, command);

  if (command.op !== "inbox" || !result.ok) return fromResult(result);

  const wait = Math.min(numberParam(url, "wait", 0), MAX_HTTP_WAIT_SECONDS);
  const inbox = z.object({ events: z.array(z.json()) }).safeParse(result.data);

  if (wait <= 0 || command.peek || !inbox.success || inbox.data.events.length > 0) {
    return fromResult(result);
  }

  const events = await bridgeWait(board, new URLSearchParams({ mode: "inbox" }), wait);
  const status = await runCommand(board, { op: "status" });
  const cursor = status.ok ? z.object({ cursor: z.number() }).safeParse(status.data) : null;

  const data: Inbox = {
    events,
    cursor: cursor !== null && cursor.success ? cursor.data.cursor : 0,
    more: false,
  };

  return json({ ok: true, data });
}

function requireAdmin(request: Request, env: Env): void {
  const configured = env.BEACHBAR_ADMIN_KEY;

  if (configured === undefined || configured.length < 24) {
    throw new BoardError(
      "UNAVAILABLE",
      "admin_key_missing",
      "This deployment has no admin key of at least 24 characters.",
      ["wrangler secret put BEACHBAR_ADMIN_KEY"],
    );
  }

  const offered = bearer(request);

  if (offered === null || !secretsEqual(offered, configured)) {
    throw new BoardError("UNAUTHORIZED", "admin_unauthorized", "The admin key is not valid.", [
      "beachbar login",
    ]);
  }
}

function registry(env: Env): DurableObjectStub<RegistryObject> {
  return env.REGISTRY.get(env.REGISTRY.idFromName(registryObjectName()));
}

function boardStub(env: Env, id: string): DurableObjectStub<BoardObject> {
  return env.BOARD.get(env.BOARD.idFromName(boardObjectName(id)));
}

async function handleAdmin(request: Request, env: Env, path: string[]): Promise<Response> {
  requireAdmin(request, env);

  const index = registry(env);

  if (path.length === 0 && request.method === "GET") return fromResult(await index.list());

  if (path.length === 0 && request.method === "POST") {
    const fields = await readFields(request);
    const input = CreateBoard.safeParse(fields);

    if (!input.success) throw invalid(input.error.issues[0]?.message ?? "invalid board");

    const id = randomId("b_", 20);
    const added = await index.add(id, input.data.name);

    if (!added.ok) return errorResponse(added.error);

    const created = await boardStub(env, id).create(id, input.data.name, input.data.owner);

    if (!created.ok) {
      await index.remove(id);

      return errorResponse(created.error);
    }

    return json({ ok: true, data: { ...added.data, owner: created.data } }, 201);
  }

  const found = await index.find(path[0]);

  if (!found.ok) return errorResponse(found.error);

  const id = found.data.id;

  if (path.length === 1 && request.method === "GET") {
    const summary = await boardStub(env, id).summary();

    return summary.ok ? json({ ok: true, data: found.data }) : errorResponse(summary.error);
  }

  if (path.length === 2 && path[1] === "archive" && request.method === "POST") {
    const archived = await boardStub(env, id).archive();

    if (!archived.ok) return errorResponse(archived.error);

    await index.markArchived(id);

    return fromResult(await index.find(id));
  }

  if (path.length === 1 && request.method === "DELETE") {
    await boardStub(env, id).destroy();
    await index.remove(id);

    return json({ ok: true, data: { id, deleted: true } });
  }

  throw new BoardError(
    "NOT_FOUND",
    "no_route",
    `No route ${request.method} /v1/boards/${path.join("/")}.`,
  );
}

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter((part) => part !== "");

  try {
    if (parts.length === 1 && parts[0] === "health") {
      return json({ ok: true, data: { service: "beachbar", version: SERVICE_VERSION } });
    }

    if (parts[0] === "v1" && parts[1] === "boards") {
      return await handleAdmin(
        request,
        env,
        parts.slice(2).map((part) => decodeURIComponent(part)),
      );
    }

    if (parts[0] === "v1" && parts[1] === "b" && parts.length >= 4) {
      return await handleBoard(
        request,
        env,
        parts[2],
        parts.slice(3).map((part) => decodeURIComponent(part)),
      );
    }

    throw new BoardError("NOT_FOUND", "no_route", `No route ${request.method} ${url.pathname}.`);
  } catch (cause) {
    if (cause instanceof BoardError) {
      const headers: HeadersInit =
        cause.code === "UNAUTHORIZED" ? { "WWW-Authenticate": 'Bearer realm="beachbar"' } : {};

      return errorResponse(cause.toBody(), headers);
    }

    console.error("beachbar worker error", cause);

    return errorResponse({
      code: "INTERNAL",
      reason: "internal",
      message: "Internal error.",
      next: [],
    });
  }
}
