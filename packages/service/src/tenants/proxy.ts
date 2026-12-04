import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";

import {
  AgentName,
  BoardError,
  BoardName,
  Role,
  isHumanName,
} from "@beachside-internal/beachbar-protocol";

import { type Result, failure } from "../board-object";
import type { Json } from "../core/board";
import type { Env } from "../env";
import {
  type BoardRequest,
  decodeCommand,
  errorResponse,
  runCommand,
  runStatus,
  upgradeSocket,
} from "../http";
import { hostedMode } from "./hosts";
import { tenantId } from "./identity";
import { type Tenant, resolveTenant } from "./resolve";

/** Headers the platform sets on a WebSocket upgrade it already authenticated. */
export const PROXY_TENANT_HEADER = "x-beachbar-proxy-tenant";
export const PROXY_BOARD_HEADER = "x-beachbar-proxy-board";
export const PROXY_ACTOR_HEADER = "x-beachbar-proxy-actor";

const BOARD_ID = /^b_[a-z2-7]{20}$/;

/** A person the platform verified: always `u.<handle>`, always a human. */
const Actor = z.strictObject({
  name: AgentName.refine(isHumanName, "people are u.<handle>"),
  kind: z.literal("human"),
  role: Role,
});

const Target = z.strictObject({
  tenant: tenantId,
  board: z.union([BoardName, z.string().regex(BOARD_ID)]),
  actor: Actor,
});

const RunInput = Target.extend({ command: z.json() });

type Target = z.infer<typeof Target>;

function unauthorized(): BoardError {
  return new BoardError("UNAUTHORIZED", "unauthorized", "This board is not available.");
}

async function boardFor(env: Env, target: Target): Promise<BoardRequest> {
  if (!hostedMode(env)) throw new BoardError("NOT_FOUND", "no_route", "Tenant hosting is off.");

  const tenant: Tenant | undefined = await resolveTenant(env, target.tenant);

  if (tenant === undefined) throw unauthorized();

  let id = target.board;

  if (!BOARD_ID.test(id)) {
    const found = await tenant.registry.find(id);

    if (!found.ok) throw unauthorized();

    id = found.data.id;
  }

  return {
    tenant,
    id,
    stub: tenant.board(id),
    auth: {
      actor: { name: target.actor.name, role: target.actor.role },
      sub: null,
      client: `platform:${target.actor.name}`,
    },
    guard: tenant.guard(),
    policy: tenant.metering(),
  };
}

/**
 * The private gateway for the hosting platform's web UI, bound only as a service binding and never
 * reachable on public HTTP. The platform authenticates the person and passes them in as a trusted
 * actor, so the browser never holds a board token.
 */
export class BoardProxy extends WorkerEntrypoint<Env> {
  /** Runs one board command as the person. Waits are not supported: use a WebSocket. */
  async run(input: z.input<typeof RunInput>): Promise<Result<Json>> {
    try {
      const parsed = RunInput.safeParse(input);

      if (!parsed.success) {
        return failure(new BoardError("INVALID", "invalid_request", "Invalid proxy request."));
      }

      const board = await boardFor(this.env, parsed.data);
      const command = decodeCommand(parsed.data.command);

      return command.op === "status" ? await runStatus(board) : await runCommand(board, command);
    } catch (cause) {
      return failure(cause);
    }
  }

  /**
   * WebSocket upgrades. The platform strips client headers, sets the proxy headers, and gets back
   * the board's own socket, so the board keeps hibernating with nothing relaying in between.
   */
  async fetch(request: Request): Promise<Response> {
    try {
      const actor = z.json().parse(JSON.parse(request.headers.get(PROXY_ACTOR_HEADER) ?? "null"));

      const target = Target.safeParse({
        tenant: request.headers.get(PROXY_TENANT_HEADER),
        board: request.headers.get(PROXY_BOARD_HEADER),
        actor,
      });

      if (!target.success) throw unauthorized();

      const board = await boardFor(this.env, target.data);
      const url = new URL(request.url);

      // The platform's own sub-name hint is ignored: people have no subagents.
      url.searchParams.delete("sub");

      return await upgradeSocket(board, request, url);
    } catch (cause) {
      if (cause instanceof BoardError) return errorResponse(cause.toBody());

      console.error("beachbar proxy error", cause);

      return errorResponse({
        code: "INTERNAL",
        reason: "internal",
        message: "Internal error.",
        next: [],
      });
    }
  }
}
