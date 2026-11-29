import { DurableObject } from "cloudflare:workers";

import { type Result, failure } from "../board-object";
import { first } from "../core/store";
import { DurableStore } from "../durable-store";
import type { Env } from "../env";
import { INITIALIZATION_LEASE_MS, tenantExists, tenantNotFound } from "./lifecycle";

export type TenantStatus = "provisioning" | "active" | "suspended" | "deleted";

type AvailableStatus = Extract<TenantStatus, "active" | "suspended">;

interface TenantRow {
  id: string;
  status: TenantStatus;
  created_at: number;
  updated_at: number;
  deleting: number;
  initialize_until: number;
}

export interface TenantRecord {
  id: string;
  status: TenantStatus;
  createdAt: number;
  updatedAt: number;
}

export type TenantState = TenantRecord & { deleting: boolean };

type Provisioning = { state: "provisioning"; initializeUntil: number } | { state: "active" };

interface Erasure {
  deleted: boolean;
  initializeUntil: number;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tenants (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('provisioning', 'active', 'suspended', 'deleted')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleting INTEGER NOT NULL DEFAULT 0,
    initialize_until INTEGER NOT NULL
  );
`;

function record(row: TenantRow): TenantRecord {
  return { id: row.id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at };
}

function operable(row: TenantRow): boolean {
  return row.deleting === 0 && (row.status === "active" || row.status === "suspended");
}

export class TenantDirectory extends DurableObject<Env> {
  private readonly store = new DurableStore(this.ctx.storage);

  active(id: string): boolean {
    return this.row(id)?.status === "active";
  }

  lookup(id: string): TenantState | null {
    const row = this.row(id);

    return row === null ? null : { ...record(row), deleting: row.deleting !== 0 };
  }

  list(after: string, limit: number): TenantRecord[] {
    if (!this.initialized()) return [];

    return this.store
      .all<TenantRow>("SELECT * FROM tenants WHERE id > ? ORDER BY id LIMIT ?", after, limit)
      .map(record);
  }

  provision(id: string): Result<Provisioning> {
    return this.store.transaction(() => {
      const row = this.row(id);

      if (row?.status === "active") return { ok: true, data: { state: "active" } };

      if (row !== null && (row.status !== "provisioning" || row.deleting !== 0)) {
        return failure(tenantExists());
      }

      const now = Date.now();
      const initializeUntil = Math.max(row?.initialize_until ?? 0, now + INITIALIZATION_LEASE_MS);

      if (row === null) this.store.script(SCHEMA);

      this.store.run(
        `INSERT INTO tenants (id, status, created_at, updated_at, initialize_until)
         VALUES (?, 'provisioning', ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET initialize_until = excluded.initialize_until,
         updated_at = excluded.updated_at`,
        id,
        now,
        now,
        initializeUntil,
      );

      return { ok: true, data: { state: "provisioning", initializeUntil } };
    });
  }

  activate(id: string): Result<null> {
    const row = this.row(id);

    if (row === null || row.deleting !== 0) return failure(tenantNotFound());

    if (row.status === "active") return { ok: true, data: null };

    if (row.status !== "provisioning") return failure(tenantExists());

    this.store.run(
      "UPDATE tenants SET status = 'active', updated_at = ? WHERE id = ?",
      Date.now(),
      id,
    );

    return { ok: true, data: null };
  }

  setStatus(id: string, status: AvailableStatus): Result<TenantRecord> {
    const row = this.row(id);

    if (row === null || !operable(row)) return failure(tenantNotFound());

    if (row.status === status) return { ok: true, data: record(row) };

    const now = Date.now();

    this.store.run("UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?", status, now, id);

    return { ok: true, data: record({ ...row, status, updated_at: now }) };
  }

  beginErase(id: string): Result<Erasure> {
    const row = this.row(id);

    if (row === null) return failure(tenantNotFound());

    if (row.status === "deleted") return { ok: true, data: { deleted: true, initializeUntil: 0 } };

    if (row.deleting === 0) {
      this.store.run(
        "UPDATE tenants SET status = 'suspended', deleting = 1, updated_at = ? WHERE id = ?",
        Date.now(),
        id,
      );
    }

    return { ok: true, data: { deleted: false, initializeUntil: row.initialize_until } };
  }

  completeErase(id: string): Result<null> {
    const row = this.row(id);

    if (row?.status === "deleted") return { ok: true, data: null };

    if (row === null || row.deleting === 0) return failure(tenantNotFound());

    this.store.run(
      "UPDATE tenants SET status = 'deleted', deleting = 0, updated_at = ? WHERE id = ?",
      Date.now(),
      id,
    );

    return { ok: true, data: null };
  }

  private initialized(): boolean {
    return (
      first(
        this.store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'"),
      ) !== null
    );
  }

  private row(id: string): TenantRow | null {
    if (!this.initialized()) return null;

    return first(this.store.all<TenantRow>("SELECT * FROM tenants WHERE id = ?", id));
  }
}
