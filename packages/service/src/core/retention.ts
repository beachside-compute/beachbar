import type { Store } from "./store";

const MESSAGE_BATCH = 256;
const SQL_BATCH = 64;

interface ExpiredMessage {
  id: number;
  body: string;
  deleted_at: number | null;
}

export function removeSearchEntry(store: Store, id: number, body: string): void {
  store.run(
    "INSERT INTO messages_fts (messages_fts, rowid, body) VALUES ('delete', ?, ?)",
    id,
    body,
  );
}

/** Removes one bounded batch. The caller's transaction includes all dependent rows. */
export function expireMessages(store: Store, cutoff: number): number {
  const roots = store.all<ExpiredMessage>(
    `SELECT thread.id, thread.body, thread.deleted_at
     FROM messages AS thread
     WHERE thread.root IS NULL AND thread.created_at < ?
       AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = thread.id AND state <> 'done')
       AND NOT EXISTS (
         SELECT 1 FROM messages AS reply WHERE reply.root = thread.id AND reply.created_at >= ?
       )
     ORDER BY thread.id LIMIT ?`,
    cutoff,
    cutoff,
    MESSAGE_BATCH,
  );

  const expired: ExpiredMessage[] = [];

  for (const root of roots) {
    const replies = store.all<ExpiredMessage>(
      "SELECT id, body, deleted_at FROM messages WHERE root = ? ORDER BY id LIMIT ?",
      root.id,
      MESSAGE_BATCH - expired.length,
    );

    expired.push(...replies);

    if (expired.length === MESSAGE_BATCH) break;

    // All replies are in the batch, so it is safe to remove their root with them.
    expired.push(root);

    if (expired.length === MESSAGE_BATCH) break;
  }

  if (expired.length === 0) return 0;

  for (const row of expired) {
    if (row.deleted_at === null) removeSearchEntry(store, row.id, row.body);
  }

  for (let start = 0; start < expired.length; start += SQL_BATCH) {
    const ids = expired.slice(start, start + SQL_BATCH).map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");

    store.run(`DELETE FROM mentions WHERE msg IN (${placeholders})`, ...ids);
    store.run(`DELETE FROM tasks WHERE state = 'done' AND id IN (${placeholders})`, ...ids);
    store.run(`DELETE FROM messages WHERE id IN (${placeholders})`, ...ids);
  }

  return expired.length;
}
