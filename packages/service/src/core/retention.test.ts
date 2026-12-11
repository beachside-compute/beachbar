import { expect, test } from "bun:test";

import {
  type BoardCommand,
  BoardError,
  MintedToken,
  PostResult,
  ThreadSummary,
} from "@beachside-internal/beachbar-protocol";
import { z } from "zod";

import { ManualClock, SqliteStore } from "../testing/sqlite-store";
import type { MeteringPolicy } from "./allowance";
import { BoardCore } from "./board";
import { hashSecret } from "./crypto";
import { incrementUsage } from "./usage";
import type { GuardVerdict } from "./guard";

const DAY_MS = 86_400_000;

function post(body: string, replyTo: number | null = null, idempotencyKey: string | null = null) {
  const command: BoardCommand = {
    op: "post",
    channel: null,
    replyTo,
    after: null,
    kind: "note",
    body,
    idempotencyKey,
  };

  return command;
}

function setup() {
  const store = new SqliteStore();
  const clock = new ManualClock();
  const board = new BoardCore(store, clock);
  const token = board.init("b_retention", "retention", "owner").token;
  const owner = board.authenticate({ tokenHash: hashSecret(token), sub: null, client: "test" });

  const write = (command: BoardCommand) =>
    PostResult.parse(board.execute(owner, command).data).message.id;

  const task = (body: string) =>
    write({ op: "task.add", channel: null, body, assignee: null, idempotencyKey: null });

  const take = (id: number) => board.execute(owner, { op: "task.take", id, channel: null });
  const done = (id: number) => board.execute(owner, { op: "task.done", id, note: "settled" });

  function trimOnNext(command: BoardCommand, retentionDays: number | null, verdict?: GuardVerdict) {
    const policy: MeteringPolicy = {
      kind: "default",
      counting: true,
      plan: {
        messages: null,
        reads: null,
        guardChecks: null,
        boards: null,
        cycleAnchor: 0,
        retentionDays,
      },
    };

    // Arrange for the next append to exercise the ordinary write-triggered trim.
    store.run("UPDATE sqlite_sequence SET seq = ((seq / 200) + 1) * 200 - 1 WHERE name = 'events'");

    return board.runMetered(owner, command, { policy, operatorModel: false, verdict });
  }

  return { store, clock, board, owner, write, task, take, done, trimOnNext };
}

test("retention removes expired content and indexes while preserving recent and active task threads", () => {
  const { store, clock, board, owner, write, task, take, done, trimOnNext } = setup();
  const expired = write(post("expirealpha @owner", null, "old-key"));
  const tombstone = write(post("expirebeta", expired));
  const recentRoot = write(post("oldroot"));
  const openTask = task("open task");
  const takenTask = task("taken task");
  const settled = task("settled task");

  board.execute(owner, { op: "message.delete", id: tombstone });
  take(takenTask);
  take(settled);
  done(settled);
  expect(store.all("SELECT msg FROM mentions WHERE msg = ?", expired)).toEqual([{ msg: expired }]);

  clock.advance(16 * DAY_MS);
  write(post("new activity", recentRoot));
  trimOnNext(post("write trigger"), 15);

  expect(
    store.all("SELECT id FROM messages WHERE id IN (?, ?, ?)", expired, tombstone, settled),
  ).toEqual([]);
  expect(store.all("SELECT msg FROM mentions WHERE msg = ?", expired)).toEqual([]);
  expect(store.all("SELECT id FROM tasks ORDER BY id")).toEqual([
    { id: openTask },
    { id: takenTask },
  ]);
  expect(
    store.all(
      "SELECT id FROM messages WHERE id IN (?, ?, ?) ORDER BY id",
      recentRoot,
      openTask,
      takenTask,
    ),
  ).toEqual([{ id: recentRoot }, { id: openTask }, { id: takenTask }]);
  expect(
    store.all(
      "SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'expirealpha OR expirebeta'",
    ),
  ).toEqual([]);
  expect(store.all("SELECT seq FROM events WHERE ts < ?", clock.now() - 15 * DAY_MS)).toEqual([]);

  const reused = write(post("key available after retention", null, "old-key"));

  expect(reused).toBeGreaterThan(expired);
});

test("retention cleans an oversized thread in batches and keeps its root while replies remain", () => {
  const { store, clock, write, trimOnNext } = setup();
  const root = write(post("oversized thread"));

  for (let n = 0; n < 280; n += 1) {
    clock.advance(1000);
    write(post("old reply", root));
  }

  clock.advance(16 * DAY_MS);
  trimOnNext(post("first trim"), 15);

  expect(store.all("SELECT id FROM messages WHERE id = ?", root)).toEqual([{ id: root }]);
  expect(store.all("SELECT id FROM messages WHERE root = ?", root)).toHaveLength(24);

  trimOnNext(post("second trim"), 15);

  expect(store.all("SELECT id FROM messages WHERE id = ? OR root = ?", root, root)).toEqual([]);
});

test("retention preserves visibility and can clean settled tasks on an archived board", () => {
  const { store, clock, board, owner, task, take, done, trimOnNext } = setup();

  const observer = MintedToken.parse(
    board.execute(owner, {
      op: "token.mint",
      agent: "observer",
      role: "observer",
      ttlSeconds: null,
    }).data,
  );

  const revocable = MintedToken.parse(
    board.execute(owner, {
      op: "token.mint",
      agent: "revocable",
      role: "worker",
      ttlSeconds: null,
    }).data,
  );

  board.execute(owner, { op: "channel.create", name: "locked", private: true, members: [] });

  const settled = task("archived task");

  take(settled);
  done(settled);
  clock.advance(16 * DAY_MS);

  const privateMessage = PostResult.parse(
    board.execute(owner, { ...post("privateretention"), channel: "locked" }).data,
  ).message.id;

  board.archive();
  trimOnNext({ op: "token.revoke", id: revocable.id }, 15);

  expect(store.all("SELECT id FROM tasks WHERE id = ?", settled)).toEqual([]);

  const watcher = board.authenticate({
    tokenHash: hashSecret(observer.token),
    sub: null,
    client: "test-observer",
  });

  const read: BoardCommand = { op: "read", thread: privateMessage, channel: null, limit: 10 };

  expect(() => board.execute(watcher, read)).toThrow(BoardError);
  expect(board.execute(owner, read).data).toMatchObject({ root: { id: privateMessage } });
});

test("null retention keeps old messages and all plans trim events at most after 30 days", () => {
  const { store, clock, write, trimOnNext } = setup();
  const old = write(post("preserved indefinitely"));

  clock.advance(35 * DAY_MS);
  trimOnNext(post("null retention trigger"), null);
  expect(store.all("SELECT id FROM messages WHERE id = ?", old)).toEqual([{ id: old }]);
  expect(store.all("SELECT seq FROM events WHERE ts < ?", clock.now() - 30 * DAY_MS)).toEqual([]);

  clock.advance(35 * DAY_MS);
  trimOnNext(post("long retention trigger"), 90);
  expect(store.all("SELECT id FROM messages WHERE id = ?", old)).toEqual([{ id: old }]);
  expect(store.all("SELECT seq FROM events WHERE ts < ?", clock.now() - 30 * DAY_MS)).toEqual([]);
});

test("a failed deletion rolls back the write, content, mentions and FTS together", () => {
  const { store, clock, write, trimOnNext } = setup();
  const expired = write(post("rollbackretention @owner"));

  clock.advance(16 * DAY_MS);
  store.run(
    `CREATE TRIGGER forbid_retention BEFORE DELETE ON messages WHEN OLD.id = ${expired}
     BEGIN SELECT RAISE(ABORT, 'simulated retention failure'); END`,
  );

  expect(() => trimOnNext(post("rolled back write"), 15)).toThrow("simulated retention failure");
  expect(store.all("SELECT id FROM messages")).toEqual([{ id: expired }]);
  expect(store.all("SELECT msg FROM mentions WHERE msg = ?", expired)).toEqual([{ msg: expired }]);
  expect(
    store.all("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'rollbackretention'"),
  ).toEqual([{ rowid: expired }]);
});

test("a multi-event write triggers retention when its first event reaches the trim marker", () => {
  const { store, clock, board, owner, write, trimOnNext } = setup();
  const expired = write(post("old post"));

  board.execute(owner, {
    op: "settings.set",
    staleMinutes: null,
    workerTasks: null,
    guard: { mode: "report", checks: ["secret"], threshold: null, onError: null },
  });
  clock.advance(16 * DAY_MS);

  const outcome = trimOnNext(post("guarded trigger"), 15, {
    checks: ["secret"],
    findings: [{ check: "secret", source: "pattern", score: 1 }],
    model: null,
    error: null,
  });

  expect(outcome).toMatchObject({ events: [200, 201] });
  expect(store.all("SELECT id FROM messages WHERE id = ?", expired)).toEqual([]);
});

test("hosted trimming uses the fresh retention policy instead of the write's stored allowance", () => {
  const { store, clock, board, owner, write } = setup();
  const old = write(post("keep after upgrade"));

  clock.advance(25 * DAY_MS);
  store.run("UPDATE sqlite_sequence SET seq = 199 WHERE name = 'events'");

  const outcome = board.execute(owner, post("trim marker"), null, {
    policy: { kind: "hosted" },
    debit: null,
  });

  expect(outcome.events).toEqual([200]);
  board.trimHostedHistory(60);
  expect(store.all("SELECT id FROM messages WHERE id = ?", old)).toEqual([{ id: old }]);

  board.trimHostedHistory(15);
  expect(store.all("SELECT id FROM messages WHERE id = ?", old)).toEqual([]);
});

function readPolicy(retentionDays: number | null): MeteringPolicy {
  return {
    kind: "default",
    counting: false,
    plan: {
      messages: null,
      reads: null,
      guardChecks: null,
      boards: null,
      cycleAnchor: 0,
      retentionDays,
    },
  };
}

test("reads hide expired messages at once, before any cleanup runs", () => {
  const { clock, board, owner, write, task } = setup();
  const old = write(post("oldnote"));
  const oldTask = task("old open task");
  const kept = write(post("oldroot"));

  clock.advance(10 * DAY_MS);
  write(post("fresh reply", kept));
  const fresh = write(post("freshnote"));

  const read = (command: BoardCommand, days: number | null) =>
    board.execute(owner, command, null, {
      policy: readPolicy(days),
      debit: null,
    }).data;

  const threadIds = (days: number | null) =>
    z
      .array(ThreadSummary)
      .parse(read({ op: "read", channel: null, thread: null, limit: 50 }, days))
      .map((thread) => thread.root.id)
      .sort((a, b) => a - b);

  expect(threadIds(null)).toEqual(expect.arrayContaining([old, oldTask, kept, fresh]));
  expect(threadIds(7)).toEqual([oldTask, kept, fresh].sort((a, b) => a - b));

  expect(() => read({ op: "read", channel: null, thread: old, limit: 50 }, 7)).toThrow(BoardError);
  expect(read({ op: "read", channel: null, thread: old, limit: 50 }, null)).toMatchObject({
    root: { id: old },
  });
  expect(read({ op: "search", query: "oldnote", limit: 10 }, 7)).toEqual([]);
  expect(read({ op: "search", query: "freshnote", limit: 10 }, 7)).toHaveLength(1);
});

test("cleanup is due only while something will expire, and removes old messages and tokens", () => {
  const { store, clock, board, owner, write } = setup();

  board.noteRetention(readPolicy(null));
  expect(board.cleanupDueAt()).toBeNull();

  write(post("note"));
  expect(board.cleanupDueAt()).toBeNull();

  board.noteRetention(readPolicy(15));
  expect(board.cleanupDueAt()).toBe(clock.now() + 15 * DAY_MS);

  const minted = MintedToken.parse(
    board.execute(owner, { op: "token.mint", agent: "helper", role: "worker", ttlSeconds: 3600 })
      .data,
  );

  clock.advance(16 * DAY_MS);
  write(post("recent"));
  expect(board.cleanup()).toBe(clock.now() + 15 * DAY_MS);

  const messages = store.all<{ body: string }>("SELECT body FROM messages ORDER BY id");
  expect(messages.map((row) => row.body)).toEqual(["recent"]);
  expect(store.all("SELECT id FROM tokens WHERE id = ?", minted.id)).toEqual([]);

  board.noteRetention(readPolicy(null));
  expect(board.cleanup()).toBeNull();
});

test("an old thread with a recent reply is due when its newest message expires", () => {
  // Due at the root's expiry, cleanup would wake daily and remove nothing until the reply expires.
  const { clock, board, write } = setup();

  board.noteRetention(readPolicy(15));

  const root = write(post("root"));

  clock.advance(10 * DAY_MS);
  write(post("reply", root));
  expect(board.cleanupDueAt()).toBe(clock.now() + 15 * DAY_MS);
});

test("a token revoked after it expired is due a week after it expired", () => {
  const { clock, board, owner } = setup();

  const minted = MintedToken.parse(
    board.execute(owner, { op: "token.mint", agent: "helper", role: "worker", ttlSeconds: 86_400 })
      .data,
  );

  const expiresAt = clock.now() + DAY_MS;

  clock.advance(3 * DAY_MS);
  board.execute(owner, { op: "token.revoke", id: minted.id });
  expect(board.cleanupDueAt()).toBe(expiresAt + 7 * DAY_MS);
});

test("cleanup also drops usage history older than the kept months", () => {
  const { store, clock, board, write } = setup();
  const longAgo = clock.now() - 800 * DAY_MS;

  incrementUsage(store, longAgo, longAgo, { reads: 3 });
  board.noteRetention(readPolicy(15));
  write(post("note"));
  board.cleanup();

  expect(store.all("SELECT * FROM usage_days WHERE period_start = ?", longAgo)).toEqual([]);
});

test("reply counts and exports leave out expired messages, and replies to them are refused early", () => {
  const { clock, board, owner, write } = setup();
  const root = write(post("root"));

  write(post("old reply", root));
  clock.advance(10 * DAY_MS);
  write(post("fresh reply", root));

  const policy = readPolicy(7);

  const run = (command: BoardCommand) =>
    board.execute(owner, command, null, { policy, debit: null }).data;

  const threads = z
    .array(ThreadSummary)
    .parse(run({ op: "read", channel: null, thread: null, limit: 50 }));

  expect(threads.find((thread) => thread.root.id === root)?.replies).toBe(1);

  const exported = z
    .object({ messages: z.array(z.object({ body: z.string() })) })
    .parse(run({ op: "export" }));

  expect(exported.messages.map((message) => message.body)).toEqual(["root", "fresh reply"]);

  const lone = write(post("lone"));

  clock.advance(10 * DAY_MS);
  expect(() =>
    board.runMetered(owner, post("late reply", lone), { policy, operatorModel: false }),
  ).toThrow(BoardError);
});
