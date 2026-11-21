import type { SqlValue, Store } from "./core/store";

/** The board's Store on Durable Object SQLite. */
export class DurableStore implements Store {
  constructor(private readonly storage: DurableObjectStorage) {}

  all<Row>(query: string, ...bindings: SqlValue[]): Row[] {
    const rows: Row[] = [];

    for (const row of this.storage.sql.exec(query, ...bindings)) {
      // SAFETY: every query names its columns, and the caller's Row type lists exactly those.
      rows.push(row as Row);
    }

    return rows;
  }

  run(query: string, ...bindings: SqlValue[]): void {
    this.storage.sql.exec(query, ...bindings).toArray();
  }

  script(sql: string): void {
    this.storage.sql.exec(sql);
  }

  transaction<T>(work: () => T): T {
    return this.storage.transactionSync(work);
  }
}
