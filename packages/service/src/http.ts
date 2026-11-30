import { z } from "zod";

import {
  AdminMintInput,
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
  Status,
  SUB_HEADER,
  SubName,
  parseFrame,
  WS_PROTOCOL,
  AgentName,
  type BoardEvent,
} from "@beachside-internal/beachbar-protocol";

import {
  ALLOWANCE_HEADER,
  AUTH_HEADER,
  type BoardObject,
  INTERNAL_WAIT_HEADER,
  METERING_HEADER,
  PROTOCOL_HEADER,
  type Result,
} from "./board-object";
import { type ContentGuard, PatternGuard } from "./content-guard";
import { AllowanceGrant, AllowanceRequest, type MeteringPolicy } from "./core/allowance";
import { CALENDAR_MONTH_ANCHOR } from "./core/billing-period";
import type { AuthInput, Json } from "./core/board";
import { hashSecret, randomId } from "./core/crypto";
import { type GuardVerdict, guardChanged } from "./core/guard";
import { requireOrdinaryAgent } from "./core/token-names";
import { boardOrigin, boardPreflight, withBoardCors } from "./cors";
import type { Env } from "./env";
import { handleMcp } from "./mcp";
import { GuardKey } from "./tenants/guard-key";
import { defaultTenant } from "./tenants/identity";
import { type Tenant, bearer, resolveTenant } from "./tenants/resolve";
import { tenantUsage, usageWindow } from "./tenants/usage-report";
import { SERVICE_VERSION } from "./version";

const BOARD_ID = /^b_[a-z2-7]{20}$/;

const Fields = z.record(z.string(), z.json());

type Fields = z.infer<typeof Fields>;

const CreateBoard = z.object({
  name: BoardName,
  owner: AgentName.default("owner"),
});

export interface BoardRequest {
  tenant: Tenant;
  id: string;
  stub: DurableObjectStub<BoardObject>;
  auth: AuthInput;
  guard: ContentGuard;
  policy: MeteringPolicy;
}

export function json(result: Result<Json> | { ok: true; data: Json }, status = 200): Response {
  return Response.json(result, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export function errorResponse(error: ErrorBody, headers: HeadersInit = {}): Response {
  const output = new Headers(headers);

  output.set("Cache-Control", "no-store");

  if (error.retryAt !== undefined) {
    output.set("Retry-After", String(Math.max(0, Math.ceil((error.retryAt - Date.now()) / 1000))));
  }

  return Response.json({ ok: false, error }, { status: HTTP_STATUS[error.code], headers: output });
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

export function boardRequest(request: Request, tenant: Tenant, boardId: string): BoardRequest {
  return {
    tenant,
    id: boardId,
    stub: tenant.board(boardId),
    auth: authFor(request),
    guard: tenant.guard(),
    policy: tenant.metering(),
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
    headers: {
      Upgrade: "websocket",
      [AUTH_HEADER]: JSON.stringify(board.auth),
      [INTERNAL_WAIT_HEADER]: "1",
    },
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

const AllowanceReply = z.object({ allowance: AllowanceRequest });

const GuardReply = z.object({
  guard: z.object({ text: z.string(), guard: GuardSettings, useOperatorModel: z.boolean() }),
});

const BoardReply = z.union([
  Envelope,
  z.object({ result: Envelope, trimHosted: z.literal(true) }),
  AllowanceReply,
  GuardReply,
  z.object({ tenantGuard: z.literal(true) }),
]);

const MAX_BOARD_CONTINUATIONS = 8;

function tooManyPhases(): BoardError {
  return new BoardError(
    "UNAVAILABLE",
    "board_busy",
    "The board allowance changed. Retry the call.",
    ["retry"],
  );
}

async function takeBlock(board: BoardRequest, request: AllowanceRequest): Promise<AllowanceGrant> {
  const policy = board.policy;

  const result = await board.tenant.registry.takeBlock(
    board.id,
    request,
    policy.kind === "default" ? policy.plan : null,
  );

  if (!result.ok) {
    const { code, reason, message, next, retryAt } = result.error;

    throw new BoardError(code, reason, message, next, retryAt);
  }

  return AllowanceGrant.parse(result.data);
}

async function modelConfigured(board: BoardRequest): Promise<boolean> {
  if (board.policy.kind === "default") {
    return board.guard.hasModel && board.policy.plan?.guardChecks !== 0;
  }

  const tenantGuard = await board.tenant.tenantGuard();

  if (tenantGuard !== null) return tenantGuard.hasModel;

  if (!board.guard.hasModel) return false;

  const plan = await board.tenant.registry.plan();

  return plan.ok && plan.data !== null && plan.data.guardChecks !== 0;
}

/**
 * `enforce` without a model would keep every post the patterns cannot judge (onError allow), so
 * it is refused unless only `secret` is checked or unchecked posts are blocked.
 */
async function requireGuardModel(board: BoardRequest, patch: GuardSettingsPatch): Promise<void> {
  if (patch.mode !== "enforce" || patch.onError === "block") return;

  if (patch.checks !== null && patch.checks.every((check) => check === "secret")) return;

  if (await modelConfigured(board)) return;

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
    await requireGuardModel(board, command.guard);

  let grant: AllowanceGrant | undefined;
  let verdict: GuardVerdict | undefined;
  let resolveTenantModel = board.policy.kind === "hosted";
  let tenantGuard: ContentGuard | null = null;

  for (let continuations = 0; ; continuations += 1) {
    const result = BoardReply.parse(
      JSON.parse(
        await board.stub.run(board.auth, command, {
          policy: board.policy,
          operatorModel: tenantGuard === null && board.guard.hasModel,
          resolveTenantModel,
          grant,
          verdict,
        }),
      ),
    );

    if ("ok" in result) return result;

    if ("trimHosted" in result) {
      try {
        const plan = await board.tenant.registry.plan();

        if (plan.ok) await board.stub.trimHostedHistory(plan.data?.retentionDays ?? null);
      } catch {
        // Retention maintenance must not replace a committed command's result.
        console.warn("Beachbar hosted retention maintenance failed");
      }

      return result.result;
    }

    if (verdict !== undefined && !("allowance" in result)) throw guardChanged();

    if (continuations === MAX_BOARD_CONTINUATIONS) throw tooManyPhases();

    if ("allowance" in result) {
      grant = await takeBlock(board, result.allowance);
      continue;
    }

    if ("tenantGuard" in result) {
      tenantGuard = await board.tenant.tenantGuard();
      resolveTenantModel = false;
      grant = undefined;
      continue;
    }

    const { text, guard, useOperatorModel } = result.guard;

    const checker =
      tenantGuard ??
      (board.guard.hasModel && !useOperatorModel
        ? new PatternGuard("operator model checks are unavailable for this request")
        : board.guard);

    verdict = await checker.check(text, guard.checks);
    grant = undefined;
  }
}

export async function runStatus(board: BoardRequest): Promise<Result<Json>> {
  const result = await runCommand(board, { op: "status" });

  if (!result.ok) return result;

  const status = Status.parse(result.data);

  if (status.me.role !== "owner") return result;

  const window = await usageWindow(board.tenant);

  if (!window.ok) return window;

  const usage = await board.stub.usageSnapshot(window.data.policy, window.data.period);

  return usage.ok ? { ok: true, data: { ...status, usage: usage.data } } : usage;
}

async function upgradeSocket(board: BoardRequest, request: Request, url: URL): Promise<Response> {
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

  let grant: AllowanceGrant | undefined;

  for (let continuations = 0; ; continuations += 1) {
    headers.set(METERING_HEADER, JSON.stringify({ policy: board.policy, grant }));
    const response = await board.stub.fetch(`https://board.internal/ws${url.search}`, { headers });

    if (response.headers.get(ALLOWANCE_HEADER) === "1") {
      const requested = AllowanceReply.parse(await response.json());

      if (continuations === MAX_BOARD_CONTINUATIONS) throw tooManyPhases();

      grant = await takeBlock(board, requested.allowance);
      continue;
    }

    if (response.status === 429) {
      const failed = Envelope.parse(await response.clone().json());

      if (!failed.ok) return errorResponse(failed.error);
    }

    return response;
  }
}

async function handleBoard(
  request: Request,
  url: URL,
  tenant: Tenant,
  boardId: string,
  path: string[],
): Promise<Response> {
  const board = boardRequest(request, tenant, boardId);

  if (path.length === 1 && path[0] === "ws" && request.method === "GET") {
    return await upgradeSocket(board, request, url);
  }

  if (request.method !== "GET" && request.method !== "DELETE") await requireAuth(board);

  const fields = await readFields(request);
  const raw = commandFor(request.method, path, url, fields, request);

  if (raw === null) {
    throw new BoardError("NOT_FOUND", "no_route", `No route ${request.method} ${url.pathname}.`);
  }

  const command = decodeCommand(raw);

  const result =
    command.op === "status" ? await runStatus(board) : await runCommand(board, command);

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

async function deleteBoard(tenant: Tenant, key: string): Promise<Result<Json>> {
  const index = tenant.registry;
  const found = await index.findForDeletion(key);

  if (!found.ok) return found;

  const { id, initializeUntil } = found.data;
  const board = tenant.board(id);

  if (!(await index.isRetired(id))) {
    const window = await usageWindow(tenant);

    if (!window.ok) return window;

    const snapshot = await board.freezeForDeletion(
      window.data.policy,
      window.data.plan?.cycleAnchor ?? CALENDAR_MONTH_ANCHOR,
      initializeUntil,
    );

    if (!snapshot.ok) return snapshot;

    if (snapshot.data !== null) {
      const saved = await index.retireBoard(id, snapshot.data);

      if (!saved.ok) return saved;
    }
  }

  const destroyed = await board.destroy(initializeUntil);

  if (!destroyed.ok) return destroyed;

  const removed = await index.remove(id);

  return removed.ok ? { ok: true, data: { id, deleted: true } } : removed;
}

async function reclaimHostedReservations(tenant: Tenant, name: string): Promise<Result<null>> {
  const index = tenant.registry;
  const expired = await index.expiredReservations(name);

  if (!expired.ok) return expired;

  for (const entry of expired.data) {
    const destroyed = await tenant.board(entry.id).destroy(entry.initializeUntil);

    if (!destroyed.ok) return destroyed;

    const removed = await index.forgetReservation(entry.id);

    if (!removed.ok) return removed;
  }

  return { ok: true, data: null };
}

async function handleAdmin(request: Request, tenant: Tenant, path: string[]): Promise<Response> {
  await tenant.requireAdmin(request);

  const index = tenant.registry;
  const hosted = tenant.id !== defaultTenant;

  if (path.length === 0 && request.method === "GET") return fromResult(await index.list());

  if (path.length === 0 && request.method === "POST") {
    const fields = await readFields(request);
    const input = CreateBoard.safeParse(fields);

    if (!input.success) throw invalid(input.error.issues[0]?.message ?? "invalid board");

    requireOrdinaryAgent(input.data.owner, hosted);

    const id = randomId("b_", 20);

    if (hosted) {
      const reclaimed = await reclaimHostedReservations(tenant, input.data.name);

      if (!reclaimed.ok) return errorResponse(reclaimed.error);

      const reserved = await index.reserveBoard(id, input.data.name);

      if (!reserved.ok) return errorResponse(reserved.error);

      const created = await tenant
        .board(id)
        .create(id, input.data.name, input.data.owner, reserved.data.initializeUntil);

      if (!created.ok) return errorResponse(created.error);

      const published = await index.publishBoard(id);

      if (!published.ok) return errorResponse(published.error);

      return json({ ok: true, data: { ...published.data, owner: created.data } }, 201);
    }

    const policy = tenant.metering();

    const added = await index.add(
      id,
      input.data.name,
      policy.kind === "default" ? (policy.plan?.boards ?? null) : null,
    );

    if (!added.ok) return errorResponse(added.error);

    const created = await tenant.board(id).create(id, input.data.name, input.data.owner);

    if (!created.ok) {
      await index.remove(id);

      return errorResponse(created.error);
    }

    return json({ ok: true, data: { ...added.data, owner: created.data } }, 201);
  }

  if (path.length === 1 && request.method === "DELETE") {
    return fromResult(await deleteBoard(tenant, path[0]));
  }

  const found = await index.find(path[0]);

  if (!found.ok) return errorResponse(found.error);

  const id = found.data.id;

  if (path.length === 1 && request.method === "GET") {
    const summary = await tenant.board(id).summary();

    return summary.ok ? json({ ok: true, data: found.data }) : errorResponse(summary.error);
  }

  if (path.length === 2 && path[1] === "archive" && request.method === "POST") {
    const archived = await tenant.board(id).archive();

    if (!archived.ok) return errorResponse(archived.error);

    await index.markArchived(id);

    return fromResult(await index.find(id));
  }

  if (path.length === 2 && path[1] === "tokens" && request.method === "POST") {
    const input = AdminMintInput.safeParse(await readFields(request));

    if (!input.success) throw invalid("Invalid token parameters.");

    const minted = await tenant.board(id).mintToken(input.data, "admin", tenant.metering());

    return minted.ok ? json(minted, 201) : errorResponse(minted.error);
  }

  throw new BoardError(
    "NOT_FOUND",
    "no_route",
    `No route ${request.method} /v1/boards/${path.join("/")}.`,
  );
}

async function handleGuardKey(request: Request, tenant: Tenant): Promise<Response> {
  await tenant.requireAdmin(request);

  if (request.method === "DELETE") {
    const removed = await tenant.setGuardKey(null);

    return removed.ok
      ? json({ ok: true, data: { configured: false } })
      : errorResponse(removed.error);
  }

  const input = GuardKey.safeParse(await readFields(request));

  if (!input.success) throw invalid("A supported guard provider and API key are required.");

  const saved = await tenant.setGuardKey(input.data);

  return saved.ok
    ? json({ ok: true, data: { configured: true, provider: input.data.provider } })
    : errorResponse(saved.error);
}

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter((part) => part !== "");
  let origin: string | null = null;

  try {
    const tenant = await resolveTenant(env, url);

    if (tenant === undefined) throw unauthorized();

    if (parts.length === 1 && parts[0] === "health") {
      return json({ ok: true, data: { service: "beachbar", version: SERVICE_VERSION } });
    }

    if (parts[0] === "v1" && parts[1] === "boards") {
      return await handleAdmin(
        request,
        tenant,
        parts.slice(2).map((part) => decodeURIComponent(part)),
      );
    }

    if (
      parts.length === 2 &&
      parts[0] === "v1" &&
      parts[1] === "usage" &&
      request.method === "GET"
    ) {
      await tenant.requireAdmin(request);

      return fromResult(await tenantUsage(tenant));
    }

    if (
      parts.length === 2 &&
      parts[0] === "v1" &&
      parts[1] === "guard-key" &&
      tenant.id !== defaultTenant &&
      (request.method === "PUT" || request.method === "DELETE")
    ) {
      return await handleGuardKey(request, tenant);
    }

    if (parts[0] === "v1" && parts[1] === "b" && parts.length >= 4) {
      const boardId = parts[2];
      const path = parts.slice(3).map((part) => decodeURIComponent(part));
      const mcp = path.length === 1 && path[0] === "mcp";

      if (!mcp) origin = boardOrigin(request, env.BEACHBAR_ALLOWED_ORIGINS);

      if (!BOARD_ID.test(boardId)) throw unauthorized();

      if (mcp) {
        return await handleMcp(request, tenant, boardId, env.BEACHBAR_ALLOWED_ORIGINS);
      }

      const preflight = boardPreflight(request, origin);

      return (
        preflight ?? withBoardCors(await handleBoard(request, url, tenant, boardId, path), origin)
      );
    }

    throw new BoardError("NOT_FOUND", "no_route", `No route ${request.method} ${url.pathname}.`);
  } catch (cause) {
    if (cause instanceof BoardError) {
      const headers: HeadersInit =
        cause.code === "UNAUTHORIZED" ? { "WWW-Authenticate": 'Bearer realm="beachbar"' } : {};

      return withBoardCors(errorResponse(cause.toBody(), headers), origin);
    }

    console.error("beachbar worker error", cause);

    return withBoardCors(
      errorResponse({
        code: "INTERNAL",
        reason: "internal",
        message: "Internal error.",
        next: [],
      }),
      origin,
    );
  }
}
