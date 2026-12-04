import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";

import {
  AgentName,
  BoardError,
  type BoardInfo,
  type ListedBoard,
  BoardName,
  HostedMintFields,
  type MintedToken,
  Plan,
  type TokenInfo,
  type UsageReport,
  checkHostedMint,
  isPersonName,
} from "@beachside-internal/beachbar-protocol";

import { type Result, failure } from "../board-object";
import type { Env } from "../env";
import type { TenantRecord, TenantState } from "./directory";
import { hostedMode } from "./hosts";
import { tenantId } from "./identity";
import { tenantNotFound } from "./lifecycle";
import { archiveBoard, createHostedBoard, deleteBoard } from "./boards";
import { GuardKey } from "./guard-key";
import { type Tenant, invalidateActive, tenantDirectory, tenantFor } from "./resolve";
import { tenantUsage } from "./usage-report";

const IdInput = z.strictObject({ id: tenantId });

const PageInput = z.strictObject({
  after: tenantId.optional(),
  limit: z.int().min(1).max(100).optional(),
});

const BoardKey = z.union([BoardName, z.string().regex(/^b_[a-z2-7]{20}$/)]);

const PlanInput = IdInput.extend({ plan: Plan.nullable() });
const StatusInput = IdInput.extend({ status: z.enum(["active", "suspended"]) });

const CreateBoardInput = IdInput.extend({
  name: BoardName,
  owner: AgentName.refine(isPersonName, "the owner is a person: u.<handle>"),
});

const BoardInput = IdInput.extend({ board: BoardKey });
const MintInput = IdInput.extend(HostedMintFields.shape).superRefine(checkHostedMint);
const RevokeInput = BoardInput.extend({ tokenId: z.string().regex(/^tok_[a-z2-7]{12}$/) });
const GuardKeyInput = IdInput.extend(GuardKey.shape);

interface TenantPage {
  tenants: TenantRecord[];
  next: string | null;
}

type TenantDetails = TenantRecord & {
  plan: Plan | null;
  usage: UsageReport | null;
  cycleAnchor: number | null;
};

function operable(tenant: TenantState | null): tenant is TenantState {
  return (
    tenant !== null &&
    !tenant.deleting &&
    (tenant.status === "active" || tenant.status === "suspended")
  );
}

function validAnchor(plan: Plan | null): boolean {
  return plan === null || plan.cycleAnchor <= Date.now();
}

function futureAnchor(): BoardError {
  return new BoardError("INVALID", "future_cycle_anchor", "The billing anchor is in the future.");
}

async function platform<S extends z.ZodType, T>(
  env: Env,
  schema: S,
  input: z.input<S>,
  run: (data: z.output<S>) => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    if (!hostedMode(env)) {
      return failure(new BoardError("NOT_FOUND", "no_route", "Tenant hosting is not configured."));
    }

    const parsed = schema.safeParse(input);

    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail = issue === undefined ? "" : `: ${issue.path.join(".")} ${issue.message}`;

      return failure(
        new BoardError("INVALID", "invalid_request", `Invalid platform request${detail}.`),
      );
    }

    return await run(parsed.data);
  } catch (cause) {
    return failure(cause);
  }
}

/** The tenant, when it is active. Board and token calls need an active tenant. */
async function activeTenant(env: Env, id: string): Promise<Result<Tenant>> {
  return (await tenantDirectory(env).active(id))
    ? { ok: true, data: tenantFor(env, id) }
    : failure(tenantNotFound());
}

async function hostedBoard(tenant: Tenant, key: string) {
  const found = await tenant.registry.find(key);

  return found.ok ? { ok: true as const, data: tenant.board(found.data.id) } : found;
}

const BOARD_BATCH = 8;

/** Calls boards a few at a time, so a tenant with many boards does not open them all at once. */
async function inBatches<T, R>(items: T[], each: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];

  for (let offset = 0; offset < items.length; offset += BOARD_BATCH) {
    results.push(...(await Promise.all(items.slice(offset, offset + BOARD_BATCH).map(each))));
  }

  return results;
}

/** Hands a new plan to every board, so a shorter retention applies before the next refill. */
async function pushPlan(tenant: Tenant): Promise<void> {
  const [boards, current] = await Promise.all([
    tenant.registry.list(),
    tenant.registry.planRevision(),
  ]);

  if (!boards.ok || !current.ok) return;

  const { plan, revision } = current.data;

  await inBatches(boards.data, async ({ id }) => await tenant.board(id).applyPlan(plan, revision));
}

/** Closes open sockets on every board, so a suspension takes effect at once. */
async function disconnectBoards(tenant: Tenant, reason: string): Promise<void> {
  const boards = await tenant.registry.list();

  if (!boards.ok) return;

  await inBatches(boards.data, async ({ id }) => await tenant.board(id).disconnectAll(reason));
}

/**
 * The private control surface for the hosting platform, bound as a service binding. It manages
 * tenants, boards and tokens. There is no HTTP equivalent and no per-tenant admin key.
 */
export class PlatformControl extends WorkerEntrypoint<Env> {
  provision(input: z.input<typeof PlanInput>): Promise<Result<TenantRecord>> {
    const env = this.env;

    return platform(env, PlanInput, input, async ({ id, plan }) => {
      if (!validAnchor(plan)) return failure(futureAnchor());

      const directory = tenantDirectory(env);
      const registry = tenantFor(env, id).registry;
      const reservation = await directory.provision(id);

      if (!reservation.ok) return reservation;

      if (reservation.data.state === "provisioning") {
        const initialized = await registry.initializeTenant(
          id,
          plan,
          reservation.data.initializeUntil,
        );

        if (!initialized.ok) return initialized;

        const completed = await registry.completeProvision(plan);

        if (!completed.ok) return completed;

        const activated = await directory.activate(id);

        if (!activated.ok) return activated;

        invalidateActive(env, id);
      }

      const state = await directory.lookup(id);

      if (state === null) return failure(tenantNotFound());

      const { status, createdAt, updatedAt } = state;

      return { ok: true, data: { id, status, createdAt, updatedAt } };
    });
  }

  list(input: z.input<typeof PageInput> = {}): Promise<Result<TenantPage>> {
    return platform(this.env, PageInput, input, async ({ after = "", limit = 50 }) => {
      const rows = await tenantDirectory(this.env).list(after, limit + 1);
      const tenants = rows.slice(0, limit);

      return {
        ok: true,
        data: { tenants, next: rows.length > limit ? (tenants.at(-1)?.id ?? null) : null },
      };
    });
  }

  inspect(input: z.input<typeof IdInput>): Promise<Result<TenantDetails>> {
    return platform<typeof IdInput, TenantDetails>(this.env, IdInput, input, async ({ id }) => {
      const state = await tenantDirectory(this.env).lookup(id);

      if (state === null) return failure(tenantNotFound());

      const { status, createdAt, updatedAt } = state;
      const tenant: TenantRecord = { id, status, createdAt, updatedAt };

      if (!operable(state)) {
        return { ok: true, data: { ...tenant, plan: null, usage: null, cycleAnchor: null } };
      }

      const context = tenantFor(this.env, id);
      const usage = await tenantUsage(context);

      if (!usage.ok) return usage;

      const plan = usage.data.plan;

      if (plan !== null) {
        return {
          ok: true,
          data: { ...tenant, plan, usage: usage.data, cycleAnchor: plan.cycleAnchor },
        };
      }

      const anchor = await context.registry.cycleAnchor();

      return anchor.ok
        ? { ok: true, data: { ...tenant, plan, usage: usage.data, cycleAnchor: anchor.data } }
        : anchor;
    });
  }

  /** Suspending closes open sockets now; other isolates stop serving within 30 seconds. */
  setStatus(input: z.input<typeof StatusInput>): Promise<Result<TenantRecord>> {
    return platform(this.env, StatusInput, input, async ({ id, status }) => {
      const result = await tenantDirectory(this.env).setStatus(id, status);

      if (!result.ok) return result;

      invalidateActive(this.env, id);

      if (status === "suspended")
        await disconnectBoards(tenantFor(this.env, id), "tenant suspended");

      return result;
    });
  }

  setPlan(input: z.input<typeof PlanInput>): Promise<Result<{ id: string; plan: Plan | null }>> {
    return platform(this.env, PlanInput, input, async ({ id, plan }) => {
      if (!validAnchor(plan)) return failure(futureAnchor());

      const tenant = await tenantDirectory(this.env).lookup(id);

      if (!operable(tenant)) return failure(tenantNotFound());

      const target = tenantFor(this.env, id);
      const result = await target.registry.setPlan(plan);

      if (!result.ok) return result;

      await pushPlan(target);

      return { ok: true, data: { id, plan } };
    });
  }

  /** Exact usage for the current period, including archived and deleted boards. */
  usage(input: z.input<typeof IdInput>): Promise<Result<UsageReport>> {
    return platform(this.env, IdInput, input, async ({ id }) => {
      const tenant = await tenantDirectory(this.env).lookup(id);

      if (!operable(tenant)) return failure(tenantNotFound());

      return await tenantUsage(tenantFor(this.env, id));
    });
  }

  createBoard(input: z.input<typeof CreateBoardInput>): Promise<Result<BoardInfo>> {
    return platform(this.env, CreateBoardInput, input, async ({ id, name, owner }) => {
      const tenant = await activeTenant(this.env, id);

      return tenant.ok ? await createHostedBoard(tenant.data, name, owner) : tenant;
    });
  }

  /** The tenant's boards. Live boards carry who is around and their task counts. */
  listBoards(input: z.input<typeof IdInput>): Promise<Result<ListedBoard[]>> {
    return platform(this.env, IdInput, input, async ({ id }) => {
      const tenant = await activeTenant(this.env, id);

      if (!tenant.ok) return tenant;

      const boards = await tenant.data.registry.list();

      if (!boards.ok) return boards;

      const listed = await inBatches(boards.data, async (board): Promise<ListedBoard> => {
        if (board.archivedAt !== null) return { ...board, activity: null };

        const activity = await tenant.data.board(board.id).activity();

        return { ...board, activity: activity.ok ? activity.data : null };
      });

      return { ok: true, data: listed };
    });
  }

  archiveBoard(input: z.input<typeof BoardInput>): Promise<Result<BoardInfo>> {
    return platform(this.env, BoardInput, input, async ({ id, board }) => {
      const tenant = await activeTenant(this.env, id);

      return tenant.ok ? await archiveBoard(tenant.data, board) : tenant;
    });
  }

  deleteBoard(input: z.input<typeof BoardInput>): Promise<Result<{ id: string; deleted: true }>> {
    return platform(this.env, BoardInput, input, async ({ id, board }) => {
      const tenant = await activeTenant(this.env, id);

      return tenant.ok ? await deleteBoard(tenant.data, board) : tenant;
    });
  }

  /** Mints a token for a sandbox, a local agent or a person's terminal session. */
  mintToken(input: z.input<typeof MintInput>): Promise<Result<MintedToken>> {
    return platform(this.env, MintInput, input, async (spec) => {
      const tenant = await activeTenant(this.env, spec.id);

      if (!tenant.ok) return tenant;

      const board = await hostedBoard(tenant.data, spec.board);

      if (!board.ok) return board;

      return await board.data.mintToken(
        {
          agent: spec.agent,
          role: spec.role,
          ttlSeconds: spec.ttlSeconds,
          sandboxId: spec.sandboxId ?? null,
        },
        "platform",
        tenant.data.metering(),
      );
    });
  }

  /** Revokes a token. Its open sockets close, and its agent shows offline at once. */
  revokeToken(input: z.input<typeof RevokeInput>): Promise<Result<TokenInfo>> {
    return platform(this.env, RevokeInput, input, async ({ id, board: key, tokenId }) => {
      const tenant = await activeTenant(this.env, id);

      if (!tenant.ok) return tenant;

      const board = await hostedBoard(tenant.data, key);

      return board.ok ? await board.data.revokeToken(tokenId, tenant.data.metering()) : board;
    });
  }

  listTokens(input: z.input<typeof BoardInput>): Promise<Result<TokenInfo[]>> {
    return platform(this.env, BoardInput, input, async ({ id, board: key }) => {
      const tenant = await activeTenant(this.env, id);

      if (!tenant.ok) return tenant;

      const board = await hostedBoard(tenant.data, key);

      return board.ok ? await board.data.listTokens() : board;
    });
  }

  /** Stores the tenant's own sealed guard key. Its checks do not count against the plan. */
  setGuardKey(
    input: z.input<typeof GuardKeyInput>,
  ): Promise<Result<{ configured: true; provider: string }>> {
    return platform(this.env, GuardKeyInput, input, async ({ id, provider, apiKey }) => {
      const tenant = await activeTenant(this.env, id);

      if (!tenant.ok) return tenant;

      const saved = await tenant.data.setGuardKey({ provider, apiKey });

      return saved.ok ? { ok: true, data: { configured: true, provider } } : saved;
    });
  }

  clearGuardKey(input: z.input<typeof IdInput>): Promise<Result<{ configured: false }>> {
    return platform(this.env, IdInput, input, async ({ id }) => {
      const tenant = await activeTenant(this.env, id);

      if (!tenant.ok) return tenant;

      const removed = await tenant.data.setGuardKey(null);

      return removed.ok ? { ok: true, data: { configured: false } } : removed;
    });
  }
}

function eraseFailure(result: Exclude<Result<unknown>, { ok: true }>) {
  return result.error.reason === "initialization_in_progress"
    ? failure(
        new BoardError(
          "CONFLICT",
          "erase_in_progress",
          "Erase is in progress. Retry in a few seconds.",
        ),
      )
    : result;
}

const ERASE_PAGE_SIZE = 32;

/** Operator-only calls, bound to a separate operator Worker, never to the platform. */
export class PlatformOperator extends WorkerEntrypoint<Env> {
  erase(input: z.input<typeof IdInput>): Promise<Result<{ id: string; deleted: true }>> {
    const env = this.env;

    return platform(env, IdInput, input, async ({ id }) => {
      const directory = tenantDirectory(env);
      const begun = await directory.beginErase(id);

      if (!begun.ok) return begun;

      invalidateActive(env, id);

      if (begun.data.deleted) return { ok: true, data: { id, deleted: true } };

      const tenant = tenantFor(env, id);
      const registry = tenant.registry;
      const sealed = await registry.sealForErase();

      if (!sealed.ok) return sealed;

      for (;;) {
        const page = await registry.boardsForErase(ERASE_PAGE_SIZE);

        if (!page.ok) return eraseFailure(page);

        if (page.data.length === 0) break;

        for (const board of page.data) {
          const destroyed = await tenant.board(board.id).destroy(board.initializeUntil);

          if (!destroyed.ok) return eraseFailure(destroyed);

          const removed = await registry.forgetErasedBoard(board.id);

          if (!removed.ok) return removed;
        }
      }

      const destroyed = await registry.destroy(begun.data.initializeUntil);

      if (!destroyed.ok) return eraseFailure(destroyed);

      const completed = await directory.completeErase(id);

      return completed.ok ? { ok: true, data: { id, deleted: true } } : completed;
    });
  }
}
