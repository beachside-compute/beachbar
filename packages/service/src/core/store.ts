export type SqlValue = string | number | null;

/**
 * The slice of SQLite the board needs. The Durable Object wraps `ctx.storage.sql`; tests wrap
 * `bun:sqlite`. Both run synchronously, so a whole command runs inside one transaction.
 */
export interface Store {
  all<Row>(query: string, ...bindings: SqlValue[]): Row[];
  run(query: string, ...bindings: SqlValue[]): void;
  script(sql: string): void;
  transaction<T>(work: () => T): T;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export function first<Row>(rows: Row[]): Row | null {
  return rows.length === 0 ? null : rows[0];
}
