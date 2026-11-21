import { Database, type SQLQueryBindings } from "bun:sqlite";

import type { Clock, SqlValue, Store } from "../core/store";

/** The board's Store on an in-memory `bun:sqlite` database, for tests. */
export class SqliteStore implements Store {
  readonly db = new Database(":memory:");

  all<Row>(query: string, ...bindings: SqlValue[]): Row[] {
    return this.db.query<Row, SQLQueryBindings[]>(query).all(...bindings);
  }

  run(query: string, ...bindings: SqlValue[]): void {
    this.db.query(query).run(...bindings);
  }

  script(sql: string): void {
    this.db.exec(sql);
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }
}

/** A clock tests move by hand. */
export class ManualClock implements Clock {
  constructor(private current = Date.UTC(2026, 10, 21, 12)) {}

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}
