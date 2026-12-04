import type { Store } from "./store";

export const SCHEMA_VERSION = 3;

const V1 = `
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE agents (
  name TEXT PRIMARY KEY,
  base TEXT NOT NULL,
  role TEXT NOT NULL,
  last_seen INTEGER NOT NULL,
  inbox_cursor INTEGER NOT NULL DEFAULT 0,
  status TEXT
);
CREATE INDEX agents_base ON agents(base);
CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE channels (
  name TEXT PRIMARY KEY,
  visibility TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE channel_members (
  channel TEXT NOT NULL,
  member TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (channel, member)
);
CREATE INDEX channel_members_member ON channel_members(member);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  root INTEGER,
  author TEXT NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  idem_key TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX messages_idem ON messages(author, idem_key) WHERE idem_key IS NOT NULL;
CREATE INDEX messages_thread ON messages(root, id);
CREATE INDEX messages_channel ON messages(channel, id);
CREATE INDEX messages_author ON messages(author, id);
CREATE TABLE mentions (target TEXT NOT NULL, msg INTEGER NOT NULL, PRIMARY KEY (target, msg));
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  state TEXT NOT NULL,
  created_by TEXT NOT NULL,
  assignee TEXT,
  holder TEXT,
  taken_at INTEGER,
  settled_at INTEGER,
  note TEXT
);
CREATE INDEX tasks_state ON tasks(state, id);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  channel TEXT,
  msg INTEGER,
  task INTEGER,
  targets TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX events_ts ON events(ts);
CREATE VIRTUAL TABLE messages_fts USING fts5(body, content='messages', content_rowid='id');
`;

const V2 = `
CREATE TABLE usage_days (
  period_start INTEGER NOT NULL,
  day TEXT NOT NULL,
  messages INTEGER NOT NULL DEFAULT 0,
  reads INTEGER NOT NULL DEFAULT 0,
  guard_checks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (period_start, day)
) WITHOUT ROWID;
CREATE TABLE allowance (
  period_start INTEGER NOT NULL,
  dimension TEXT NOT NULL,
  entitlement INTEGER,
  revision INTEGER NOT NULL,
  PRIMARY KEY (period_start, dimension)
) WITHOUT ROWID;
CREATE TABLE metering_plan (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  period_start INTEGER NOT NULL,
  plan TEXT,
  revision INTEGER NOT NULL
);
CREATE TABLE read_grace (
  period_start INTEGER NOT NULL,
  identity TEXT NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (period_start, identity)
) WITHOUT ROWID;
`;

const V3 = `
ALTER TABLE agents ADD COLUMN kind TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE tokens ADD COLUMN sandbox_id TEXT;
`;

/** True once the board was created. Checked without writing, so unknown IDs leave no storage. */
export function isInitialized(store: Store): boolean {
  return (
    store.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    ).length > 0
  );
}

export function migrate(store: Store): void {
  if (migrateInitialized(store)) return;

  store.script(V1 + V2 + V3);
  store.run("INSERT INTO meta (k, v) VALUES ('schema_version', ?)", String(SCHEMA_VERSION));
}

/** Upgrade an existing board. An unknown board is never initialized by a read. */
export function migrateInitialized(store: Store): boolean {
  if (!isInitialized(store)) return false;

  const rows = store.all<{ v: string }>("SELECT v FROM meta WHERE k = 'schema_version'");
  const version = rows.length === 0 ? 0 : Number(rows[0].v);

  if (version === SCHEMA_VERSION) return true;

  if (version > SCHEMA_VERSION) {
    throw new Error(`board schema ${version} is newer than this service (${SCHEMA_VERSION})`);
  }

  store.transaction(() => {
    // Some existing boards predate these indexes even though they have schema version 1.
    store.script(`
      CREATE INDEX IF NOT EXISTS channel_members_member ON channel_members(member);
      CREATE INDEX IF NOT EXISTS messages_author ON messages(author, id);
    `);

    if (version < 2) store.script(V2);

    if (version < 3) store.script(V3);

    store.run(
      "INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      String(SCHEMA_VERSION),
    );
  });

  return true;
}
