import { WorkerEntrypoint } from "cloudflare:workers";
import { z } from "zod";

import {
  BoardError,
  HostedMintInput,
  type MintedToken,
  Plan,
  type UsageReport,
} from "@beachside-internal/beachbar-protocol";

import { type Result, failure } from "../board-object";
import { hashSecret, newToken } from "../core/crypto";
import type { Env } from "../env";
import type { TenantRecord, TenantState } from "./directory";
import { tenantHosts } from "./hosts";
import { tenantId } from "./identity";
import { tenantNotFound } from "./lifecycle";
import { hostedPersonName } from "./person";
import { invalidateActive, tenantDirectory, tenantFor } from "./resolve";
import { tenantUsage } from "./usage-report";

const IdInput = z.strictObject({ id: tenantId });

const PageInput = z.strictObject({
  after: tenantId.optional(),
  limit: z.int().min(1).max(100).optional(),
});

const PlanInput = IdInput.extend({ plan: Plan.nullable() });
const StatusInput = IdInput.extend({ status: z.enum(["active", "suspended"]) });
const MintInput = IdInput.extend(HostedMintInput.shape);

interface AdminKey {
  id: string;
  adminKey: string;
}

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
    if (tenantHosts(env) === undefined) {
      return failure(new BoardError("NOT_FOUND", "no_route", "Tenant hosting is not configured."));
    }

    const parsed = schema.safeParse(input);

    if (!parsed.success) {
      return failure(new BoardError("INVALID", "invalid_request", "Invalid platform request."));
    }

    return await run(parsed.data);
  } catch (cause) {
    return failure(cause);
  }
}

export class PlatformControl extends WorkerEntrypoint<Env> {
  provision(input: z.input<typeof PlanInput>): Promise<Result<AdminKey>> {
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

        const activated = await directory.activate(id);

        if (!activated.ok) return activated;

        invalidateActive(env, id);
      }

      const adminKey = newToken();
      const claimed = await registry.claimInitialAdmin(hashSecret(adminKey), plan);

      return claimed.ok ? { ok: true, data: { id, adminKey } } : claimed;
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

  setPlan(input: z.input<typeof PlanInput>): Promise<Result<{ id: string; plan: Plan | null }>> {
    return platform(this.env, PlanInput, input, async ({ id, plan }) => {
      if (!validAnchor(plan)) return failure(futureAnchor());

      const tenant = await tenantDirectory(this.env).lookup(id);

      if (!operable(tenant)) return failure(tenantNotFound());

      const result = await tenantFor(this.env, id).registry.setPlan(plan);

      return result.ok ? { ok: true, data: { id, plan } } : result;
    });
  }

  mintToken(input: z.input<typeof MintInput>): Promise<Result<MintedToken>> {
    return platform(this.env, MintInput, input, async ({ id, board, agent, role, ttlSeconds }) => {
      if (!(await tenantDirectory(this.env).active(id))) return failure(tenantNotFound());

      const tenant = tenantFor(this.env, id);
      const target = await tenant.registry.find(board);

      if (!target.ok) return target;

      return await tenant
        .board(target.data.id)
        .mintToken(
          { agent: hostedPersonName(id, agent), role, ttlSeconds },
          "platform",
          tenant.metering(),
        );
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

export class PlatformOperator extends WorkerEntrypoint<Env> {
  setStatus(input: z.input<typeof StatusInput>): Promise<Result<TenantRecord>> {
    return platform(this.env, StatusInput, input, async ({ id, status }) => {
      const result = await tenantDirectory(this.env).setStatus(id, status);

      if (result.ok) invalidateActive(this.env, id);

      return result;
    });
  }

  rotateAdminKey(input: z.input<typeof IdInput>): Promise<Result<AdminKey>> {
    return platform(this.env, IdInput, input, async ({ id }) => {
      const tenant = await tenantDirectory(this.env).lookup(id);

      if (!operable(tenant)) return failure(tenantNotFound());

      const adminKey = newToken();
      const result = await tenantFor(this.env, id).registry.rotateAdminKey(hashSecret(adminKey));

      return result.ok ? { ok: true, data: { id, adminKey } } : result;
    });
  }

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
