import { DurableObject } from "cloudflare:workers";

import { type BoardInfo, BoardError } from "@beachside-internal/beachbar-protocol";

import { type Result, failure } from "./board-object";
import { first } from "./core/store";
import { DurableStore } from "./durable-store";
import type { Env } from "./env";

interface BoardRow {
  id: string;
  name: string;
  created_at: number;
  archived_at: number | null;
}

function toInfo(row: BoardRow): BoardInfo {
  return { id: row.id, name: row.name, createdAt: row.created_at, archivedAt: row.archived_at };
}

/** The board index for one account. It is never on the hot path of board traffic. */
export class RegistryObject extends DurableObject<Env> {
  private readonly store: DurableStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new DurableStore(ctx.storage);
    this.store.script(`
      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        archived_at INTEGER
      );
    `);
  }

  async add(id: string, name: string): Promise<Result<BoardInfo>> {
    try {
      const existing = this.store.all<BoardRow>("SELECT * FROM boards WHERE name = ?", name);

      if (existing.length > 0) {
        throw new BoardError("CONFLICT", "board_exists", `A board named ${name} exists.`, [
          "beachbar board ls",
        ]);
      }

      const now = Date.now();

      this.store.run("INSERT INTO boards (id, name, created_at) VALUES (?, ?, ?)", id, name, now);

      return { ok: true, data: { id, name, createdAt: now, archivedAt: null } };
    } catch (cause) {
      return failure(cause);
    }
  }

  async list(): Promise<Result<BoardInfo[]>> {
    const rows = this.store.all<BoardRow>("SELECT * FROM boards ORDER BY created_at");

    return { ok: true, data: rows.map((row) => toInfo(row)) };
  }

  /** Finds a board by ID or by name. */
  async find(key: string): Promise<Result<BoardInfo>> {
    const row = first(
      this.store.all<BoardRow>("SELECT * FROM boards WHERE id = ? OR name = ?", key, key),
    );

    if (row === null) {
      return failure(
        new BoardError("NOT_FOUND", "board_not_found", `There is no board ${key}.`, [
          "beachbar board ls",
        ]),
      );
    }

    return { ok: true, data: toInfo(row) };
  }

  async markArchived(id: string): Promise<Result<null>> {
    this.store.run(
      "UPDATE boards SET archived_at = coalesce(archived_at, ?) WHERE id = ?",
      Date.now(),
      id,
    );

    return { ok: true, data: null };
  }

  async remove(id: string): Promise<Result<null>> {
    this.store.run("DELETE FROM boards WHERE id = ?", id);

    return { ok: true, data: null };
  }
}
