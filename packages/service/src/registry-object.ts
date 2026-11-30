import { DurableObject } from "cloudflare:workers";

import {
  type BoardInfo,
  BoardError,
  type BoardUsage,
  Plan,
} from "@beachside-internal/beachbar-protocol";

import { type Result, failure } from "./board-object";
import { type AllowanceGrant, AllowanceRequest } from "./core/allowance";
import { CALENDAR_MONTH_ANCHOR } from "./core/billing-period";
import { secretsEqual } from "./core/crypto";
import { first } from "./core/store";
import { DurableStore } from "./durable-store";
import type { Env } from "./env";
import { type RetiredBoard, TenantAllowance } from "./tenants/allowance";
import {
  type SealedGuardKey,
  guardKeyUnavailable,
  loadGuardKey,
  storeGuardKey,
} from "./tenants/guard-key";
import { defaultTenant } from "./tenants/identity";
import {
  INITIALIZATION_LEASE_MS,
  initializationExpired,
  initializing,
  tenantExists,
  tenantNotFound,
} from "./tenants/lifecycle";

interface BoardRow {
  id: string;
  name: string;
  created_at: number;
  archived_at: number | null;
}

interface HostedBoardRow extends BoardRow {
  pending: number;
  initialize_until: number;
}

interface TenantRow {
  id: string;
  admin_hash: string | null;
  plan: string | null;
  cycle_anchor: number | null;
  plan_revision: number;
  created_at: number;
  updated_at: number;
  sealed: number;
}

interface BoardReservation {
  id: string;
  initializeUntil: number;
}

const BOARDS = `
  CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    archived_at INTEGER
  );
`;

const HOSTED = `
  CREATE TABLE tenant (
    id TEXT PRIMARY KEY,
    admin_hash TEXT,
    plan TEXT,
    cycle_anchor INTEGER,
    plan_revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    sealed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    pending INTEGER NOT NULL,
    initialize_until INTEGER NOT NULL
  );
`;

function toInfo(row: BoardRow): BoardInfo {
  return { id: row.id, name: row.name, createdAt: row.created_at, archivedAt: row.archived_at };
}

function boardExists(name: string): BoardError {
  return new BoardError("CONFLICT", "board_exists", `A board named ${name} exists.`, [
    "beachbar board ls",
  ]);
}

function boardNotFound(key: string): BoardError {
  return new BoardError("NOT_FOUND", "board_not_found", `There is no board ${key}.`, [
    "beachbar board ls",
  ]);
}

function planJson(plan: Plan | null): string | null {
  return plan === null ? null : JSON.stringify(Plan.parse(plan));
}

function parsePlan(row: TenantRow): Plan | null {
  return row.plan === null ? null : Plan.parse(JSON.parse(row.plan));
}

function initialPlanConflict(): BoardError {
  return new BoardError(
    "CONFLICT",
    "initial_plan_changed",
    "This tenant ID was provisioned with a different initial plan.",
  );
}

/** One tenant's board index and, for hosted tenants, its configuration. */
export class RegistryObject extends DurableObject<Env> {
  private readonly store = new DurableStore(this.ctx.storage);

  private readonly allowance = new TenantAllowance(this.store);

  private readonly isDefault = this.ctx.id.name === defaultTenant;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    if (this.isDefault) this.store.script(BOARDS);
  }

  initializeTenant(id: string, plan: Plan | null, initializeUntil: number): Result<null> {
    if (this.isDefault || this.ctx.id.name !== id) return failure(tenantNotFound());

    if (Date.now() >= initializeUntil) return failure(initializationExpired());

    return this.store.transaction(() => {
      const existing = this.tenantRow();

      if (existing !== null) {
        if (existing.sealed !== 0) return failure(tenantNotFound());

        if (existing.plan !== planJson(plan)) return failure(initialPlanConflict());

        return { ok: true, data: null };
      }

      const now = Date.now();

      this.store.script(HOSTED);
      this.allowance.initialize();
      this.store.run(
        "INSERT INTO tenant (id, plan, cycle_anchor, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        id,
        planJson(plan),
        plan?.cycleAnchor ?? null,
        now,
        now,
      );

      return { ok: true, data: null };
    });
  }

  claimInitialAdmin(hash: string, plan: Plan | null): Result<null> {
    const row = this.tenantRow();

    if (row === null || row.sealed !== 0) return failure(tenantNotFound());

    if (row.admin_hash !== null) return failure(tenantExists());

    if (row.plan !== planJson(plan)) return failure(initialPlanConflict());

    this.store.run("UPDATE tenant SET admin_hash = ?, updated_at = ?", hash, Date.now());

    return { ok: true, data: null };
  }

  verifyAdmin(hash: string): boolean {
    const row = this.tenantRow();

    return (
      row !== null &&
      row.sealed === 0 &&
      row.admin_hash !== null &&
      secretsEqual(hash, row.admin_hash)
    );
  }

  rotateAdminKey(hash: string): Result<null> {
    const row = this.tenantRow();

    if (row === null || row.sealed !== 0) return failure(tenantNotFound());

    this.store.run("UPDATE tenant SET admin_hash = ?, updated_at = ?", hash, Date.now());

    return { ok: true, data: null };
  }

  guardKey(): Result<SealedGuardKey | null> {
    if (!this.hostedAvailable()) return failure(tenantNotFound());

    try {
      return { ok: true, data: loadGuardKey(this.store) };
    } catch {
      return failure(guardKeyUnavailable());
    }
  }

  setGuardKey(key: SealedGuardKey | null): Result<null> {
    if (!this.hostedAvailable()) return failure(tenantNotFound());

    try {
      this.store.transaction(() => storeGuardKey(this.store, key));

      return { ok: true, data: null };
    } catch {
      return failure(guardKeyUnavailable());
    }
  }

  plan(): Result<Plan | null> {
    const row = this.tenantRow();

    if (row === null || row.sealed !== 0) return failure(tenantNotFound());

    return { ok: true, data: parsePlan(row) };
  }

  cycleAnchor(): Result<number | null> {
    const row = this.tenantRow();

    if (row === null || row.sealed !== 0) return failure(tenantNotFound());

    return { ok: true, data: row.cycle_anchor };
  }

  setPlan(plan: Plan | null): Result<null> {
    const row = this.tenantRow();

    if (row === null || row.sealed !== 0) return failure(tenantNotFound());

    if (row.admin_hash === null) return failure(initializing());

    if (
      (row.plan !== null && plan === null) ||
      (row.cycle_anchor !== null && plan !== null && plan.cycleAnchor !== row.cycle_anchor)
    ) {
      return failure(
        new BoardError(
          "CONFLICT",
          "plan_cycle_immutable",
          `The tenant's billing anchor is ${row.cycle_anchor}. To remove limits, submit an unlimited plan with this anchor.`,
        ),
      );
    }

    const next = planJson(plan);

    if (row.plan === next) return { ok: true, data: null };

    this.store.run(
      "UPDATE tenant SET plan = ?, cycle_anchor = ?, plan_revision = plan_revision + 1, updated_at = ?",
      next,
      plan?.cycleAnchor ?? row.cycle_anchor,
      Date.now(),
    );

    return { ok: true, data: null };
  }

  async add(id: string, name: string, maxBoards: number | null = null): Promise<Result<BoardInfo>> {
    try {
      if (!this.isDefault) throw tenantNotFound();

      return this.store.transaction(() => {
        const existing = this.store.all<BoardRow>("SELECT * FROM boards WHERE name = ?", name);

        if (existing.length > 0) throw boardExists(name);

        this.requireBoardSlot(maxBoards);
        const now = Date.now();

        this.store.run("INSERT INTO boards (id, name, created_at) VALUES (?, ?, ?)", id, name, now);

        return { ok: true, data: { id, name, createdAt: now, archivedAt: null } };
      });
    } catch (cause) {
      return failure(cause);
    }
  }

  reserveBoard(id: string, name: string): Result<BoardReservation> {
    try {
      return this.store.transaction(() => {
        const tenant = this.tenantRow();

        if (tenant === null || tenant.sealed !== 0) return failure(tenantNotFound());

        const existing = first(
          this.store.all<HostedBoardRow>("SELECT * FROM boards WHERE name = ?", name),
        );

        if (existing !== null) {
          return failure(existing.pending === 1 ? initializing() : boardExists(name));
        }

        this.requireBoardSlot(parsePlan(tenant)?.boards ?? null);
        const now = Date.now();
        const initializeUntil = now + INITIALIZATION_LEASE_MS;

        this.store.run(
          "INSERT INTO boards (id, name, created_at, pending, initialize_until) VALUES (?, ?, ?, 1, ?)",
          id,
          name,
          now,
          initializeUntil,
        );

        return { ok: true, data: { id, initializeUntil } };
      });
    } catch (cause) {
      return failure(cause);
    }
  }

  publishBoard(id: string): Result<BoardInfo> {
    return this.store.transaction(() => {
      if (!this.hostedAvailable()) return failure(tenantNotFound());

      const row = first(
        this.store.all<BoardRow>(
          "UPDATE boards SET pending = 0 WHERE id = ? AND pending = 1 AND initialize_until > ? RETURNING *",
          id,
          Date.now(),
        ),
      );

      if (row === null) return failure(initializationExpired());

      this.store.run(
        "UPDATE tenant SET cycle_anchor = ? WHERE cycle_anchor IS NULL",
        CALENDAR_MONTH_ANCHOR,
      );

      return { ok: true, data: toInfo(row) };
    });
  }

  expiredReservations(name: string): Result<BoardReservation[]> {
    if (!this.hostedAvailable()) return failure(tenantNotFound());

    return {
      ok: true,
      data: this.store.all<BoardReservation>(
        `SELECT id, initialize_until AS initializeUntil FROM boards
         WHERE pending = 1 AND initialize_until <= ?
         ORDER BY name = ? DESC, initialize_until LIMIT 16`,
        Date.now(),
        name,
      ),
    };
  }

  forgetReservation(id: string): Result<null> {
    if (!this.hostedAvailable()) return failure(tenantNotFound());

    this.store.run(
      "DELETE FROM boards WHERE id = ? AND pending = 1 AND initialize_until <= ?",
      id,
      Date.now(),
    );

    return { ok: true, data: null };
  }

  async list(): Promise<Result<BoardInfo[]>> {
    if (!this.available()) return failure(tenantNotFound());

    const rows = this.store.all<BoardRow>(
      `SELECT * FROM boards WHERE ${this.visibleBoards()} ORDER BY created_at`,
    );

    return { ok: true, data: rows.map((row) => toInfo(row)) };
  }

  /** Finds a board by ID or by name. */
  async find(key: string): Promise<Result<BoardInfo>> {
    if (!this.available()) return failure(tenantNotFound());

    const row = first(
      this.store.all<BoardRow>(
        `SELECT * FROM boards WHERE ${this.visibleBoards()} AND (id = ? OR name = ?)`,
        key,
        key,
      ),
    );

    return row === null ? failure(boardNotFound(key)) : { ok: true, data: toInfo(row) };
  }

  findForDeletion(key: string): Result<BoardReservation> {
    if (!this.available()) return failure(tenantNotFound());

    const deadline = this.isDefault ? "0" : "initialize_until";

    const row = first(
      this.store.all<BoardReservation>(
        `SELECT id, ${deadline} AS initializeUntil FROM boards WHERE id = ? OR name = ?`,
        key,
        key,
      ),
    );

    return row === null ? failure(boardNotFound(key)) : { ok: true, data: row };
  }

  takeBlock(
    boardId: string,
    request: AllowanceRequest,
    defaultPlan: Plan | null = null,
  ): Result<AllowanceGrant> {
    const parsed = AllowanceRequest.safeParse(request);

    if (!parsed.success) {
      return failure(new BoardError("INVALID", "invalid_allowance", "Invalid allowance request."));
    }

    return this.store.transaction(() => {
      const tenant = this.tenantRow();

      if (!this.isDefault && (tenant === null || tenant.sealed !== 0)) {
        return failure(tenantNotFound());
      }

      const board = first(
        this.store.all<BoardRow>(
          `SELECT * FROM boards WHERE ${this.visibleBoards()} AND id = ?`,
          boardId,
        ),
      );

      if (board === null) return failure(boardNotFound(boardId));

      const plan = tenant === null ? defaultPlan : parsePlan(tenant);

      const grant = this.allowance.take(
        boardId,
        parsed.data,
        plan,
        tenant?.plan_revision ?? 0,
        Date.now(),
      );

      this.allowance.prune(plan?.cycleAnchor ?? CALENDAR_MONTH_ANCHOR, grant.period.startsAt);

      return { ok: true, data: grant };
    });
  }

  isRetired(boardId: string): boolean {
    return this.allowance.isRetired(boardId);
  }

  retireBoard(id: string, report: BoardUsage): Result<null> {
    return this.store.transaction(() => {
      if (!this.available()) return failure(tenantNotFound());

      if (this.allowance.isRetired(id)) return { ok: true, data: null };

      const board = first(this.store.all<BoardRow>("SELECT * FROM boards WHERE id = ?", id));

      if (board === null) return failure(boardNotFound(id));

      this.allowance.retire(id, board.name, report);
      this.allowance.prune(
        this.tenantRow()?.cycle_anchor ?? CALENDAR_MONTH_ANCHOR,
        report.period.startsAt,
      );

      return { ok: true, data: null };
    });
  }

  retiredUsage(periodStartsAt: number): Result<RetiredBoard[]> {
    if (!this.available()) return failure(tenantNotFound());

    return { ok: true, data: this.allowance.retiredUsage(periodStartsAt) };
  }

  async markArchived(id: string): Promise<Result<null>> {
    if (!this.available()) return failure(tenantNotFound());

    this.store.run(
      "UPDATE boards SET archived_at = coalesce(archived_at, ?) WHERE id = ?",
      Date.now(),
      id,
    );

    return { ok: true, data: null };
  }

  async remove(id: string): Promise<Result<null>> {
    if (!this.available()) return failure(tenantNotFound());

    this.store.run("DELETE FROM boards WHERE id = ?", id);

    return { ok: true, data: null };
  }

  sealForErase(): Result<null> {
    if (this.isDefault) return failure(tenantNotFound());

    if (this.tenantRow() !== null) this.store.run("UPDATE tenant SET sealed = 1 WHERE sealed = 0");

    return { ok: true, data: null };
  }

  boardsForErase(limit: number): Result<BoardReservation[]> {
    if (this.isDefault) return failure(tenantNotFound());

    const row = this.tenantRow();

    if (row === null) return { ok: true, data: [] };

    if (row.sealed === 0) return failure(initializing());

    return {
      ok: true,
      data: this.store
        .all<HostedBoardRow>("SELECT * FROM boards ORDER BY id LIMIT ?", limit)
        .map((board) => ({ id: board.id, initializeUntil: board.initialize_until })),
    };
  }

  forgetErasedBoard(id: string): Result<null> {
    if (this.isDefault) return failure(tenantNotFound());

    const row = this.tenantRow();

    if (row !== null) {
      if (row.sealed === 0) return failure(tenantNotFound());

      this.store.run("DELETE FROM boards WHERE id = ?", id);
    }

    return { ok: true, data: null };
  }

  async destroy(initializeUntil: number): Promise<Result<null>> {
    if (this.isDefault) return failure(tenantNotFound());

    if (Date.now() < initializeUntil) return failure(initializing());

    const row = this.tenantRow();

    if (row === null) return { ok: true, data: null };

    if (row.sealed === 0 || first(this.store.all("SELECT id FROM boards LIMIT 1")) !== null) {
      return failure(initializing());
    }

    await this.ctx.storage.deleteAll();

    return { ok: true, data: null };
  }

  private tenantRow(): TenantRow | null {
    if (this.isDefault) return null;

    const schema = first(
      this.store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenant'"),
    );

    return schema === null ? null : first(this.store.all<TenantRow>("SELECT * FROM tenant"));
  }

  private hostedAvailable(): boolean {
    return this.tenantRow()?.sealed === 0;
  }

  private available(): boolean {
    return this.isDefault || this.hostedAvailable();
  }

  private visibleBoards(): string {
    const available = this.isDefault ? "1 = 1" : "pending = 0";

    return this.allowance.initialized()
      ? `${available} AND id NOT IN (SELECT id FROM retired_boards)`
      : available;
  }

  private requireBoardSlot(maxBoards: number | null): void {
    if (maxBoards === null) return;

    const result = first(this.store.all<{ count: number }>("SELECT count(*) AS count FROM boards"));

    if (result !== null && result.count >= maxBoards) {
      throw new BoardError("CONFLICT", "board_limit", "The tenant's board limit is reached.", [
        "beachbar usage",
      ]);
    }
  }
}
