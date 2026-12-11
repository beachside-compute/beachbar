import { describe, expect, test } from "bun:test";

import {
  type BoardCommand,
  BoardError,
  Inbox,
  Message,
  MintedToken,
  PostResult,
  type Role,
  Status,
  Task,
  Thread,
  ThreadSummary,
} from "@beachside-internal/beachbar-protocol";
import { z } from "zod";

import { ManualClock, SqliteStore } from "../testing/sqlite-store";
import { BoardCore, EventRejection, type Json, type Subscription } from "./board";
import { hashSecret } from "./crypto";
import { parseMentions } from "./mentions";

const WEEK = 7 * 86_400;

interface Harness {
  board: BoardCore;
  clock: ManualClock;
  store: SqliteStore;
  owner: string;
  run(token: string, command: BoardCommand, sub?: string): Json;
  mint(agent: string, role: Role): string;
}

function setup(): Harness {
  const store = new SqliteStore();
  const clock = new ManualClock();
  const board = new BoardCore(store, clock);
  const owner = board.init("b_test", "fix-auth", "owner").token;

  const run = (token: string, command: BoardCommand, sub?: string): Json =>
    board.execute(
      board.authenticate({ tokenHash: hashSecret(token), sub: sub ?? null, client: "test" }),
      command,
    ).data;

  const mint = (agent: string, role: Role): string =>
    MintedToken.parse(run(owner, { op: "token.mint", agent, role, ttlSeconds: WEEK })).token;

  return { board, clock, store, owner, run, mint };
}

function failure(work: () => Json): BoardError {
  try {
    work();
  } catch (cause) {
    if (cause instanceof BoardError) return cause;

    throw cause;
  }

  throw new Error("expected a BoardError");
}

function addTask(harness: Harness, body: string, assignee: string | null = null): number {
  return PostResult.parse(
    harness.run(harness.owner, {
      op: "task.add",
      channel: null,
      body,
      assignee,
      idempotencyKey: null,
    }),
  ).message.id;
}

function post(
  harness: Harness,
  token: string,
  body: string,
  channel: string | null = null,
): number {
  return PostResult.parse(
    harness.run(token, {
      op: "post",
      channel,
      replyTo: null,
      after: null,
      kind: "note",
      body,
      idempotencyKey: null,
    }),
  ).message.id;
}

function inbox(harness: Harness, token: string, sub?: string): Inbox {
  return Inbox.parse(harness.run(token, { op: "inbox", peek: false, limit: 50 }, sub));
}

describe("tasks", () => {
  test("observers cannot be assigned tasks and future workers can", () => {
    const harness = setup();
    harness.mint("watcher", "observer");

    expect(failure(() => addTask(harness, "Observe", "watcher")).reason).toBe("assignee_read_only");

    const id = addTask(harness, "Preassign work", "future/reviewer");

    const assign = (agent: string): Json =>
      harness.run(harness.owner, { op: "task.assign", id, agent });

    expect(failure(() => assign("watcher/reviewer")).reason).toBe("assignee_read_only");

    const future = harness.mint("future", "worker");

    const taken = Task.parse(
      harness.run(future, { op: "task.take", id, channel: null }, "reviewer"),
    );

    expect(taken.holder).toBe("future/reviewer");

    const writer = harness.mint("watcher", "worker");

    expect(Task.parse(assign("watcher")).assignee).toBe("watcher");
    expect(Task.parse(harness.run(writer, { op: "task.take", id, channel: null })).holder).toBe(
      "watcher",
    );
  });

  test("exactly one agent wins a take", () => {
    const harness = setup();
    const first = harness.mint("worker-1", "worker");
    const second = harness.mint("worker-2", "worker");
    const id = addTask(harness, "Add a rate limiter");

    const taken = Task.parse(harness.run(first, { op: "task.take", id, channel: null }));

    expect(taken.holder).toBe("worker-1");
    expect(failure(() => harness.run(second, { op: "task.take", id, channel: null })).reason).toBe(
      "task_taken",
    );
  });

  test("a held-task refusal commits an event for opted-in owners without changing the task", () => {
    const harness = setup();
    const holder = harness.mint("worker-1", "worker");
    const other = harness.mint("worker-2", "worker");
    const outsider = harness.mint("outsider", "worker");
    const channel = "private-task";

    harness.run(harness.owner, {
      op: "channel.create",
      name: channel,
      private: true,
      members: ["worker-1", "worker-2"],
    });

    const id = PostResult.parse(
      harness.run(harness.owner, {
        op: "task.add",
        channel,
        assignee: null,
        body: "Task brief",
        idempotencyKey: null,
      }),
    ).message.id;

    const take: BoardCommand = { op: "task.take", id, channel: null };
    const taken = Task.parse(harness.run(holder, take));
    const refusal = failure(() => harness.run(other, take));

    expect(refusal.toBody()).toEqual({
      code: "CONFLICT",
      reason: "task_taken",
      message: `#${id} is held by worker-1.`,
      next: ["beachbar task take --next"],
    });

    if (!(refusal instanceof EventRejection)) throw refusal;

    const legacyOwner: Subscription = {
      mode: "all",
      identity: "owner",
      role: "owner",
      tokenId: "test",
      thread: null,
      advance: false,
    };

    const optedIn = { ...legacyOwner, taskRefusals: true };

    const event = expect.objectContaining({
      type: "task.take_refused",
      actor: "worker-2",
      channel,
      message: null,
      detail: "worker-1",
      reason: "all",
    });

    expect(harness.board.deliver(optedIn, refusal.events)).toEqual([event]);
    expect(harness.board.deliver(legacyOwner, refusal.events)).toEqual([]);
    expect(
      harness.board.deliver({ ...optedIn, mode: "thread", thread: id }, refusal.events),
    ).toEqual([]);
    expect(harness.board.deliver({ ...optedIn, mode: "tasks" }, refusal.events)).toEqual([]);
    expect(
      harness.board.deliver({ ...optedIn, identity: "worker-1", role: "worker" }, refusal.events),
    ).toEqual([]);
    expect(harness.board.pending(optedIn).events).toEqual([]);
    expect(
      inbox(harness, harness.owner).events.some(({ type }) => type === "task.take_refused"),
    ).toBe(false);

    const before = harness.board.head();

    expect(failure(() => harness.run(outsider, take)).reason).toBe("task_not_found");
    expect(harness.board.head()).toBe(before);
    expect(Task.parse(harness.run(holder, take))).toEqual(taken);

    harness.run(holder, { op: "task.release", id, note: "Handing it back" });
    harness.run(other, take);

    const [recorded] = harness.board.deliver(optedIn, refusal.events);

    expect(recorded?.task?.holder).toBe("worker-2");
    expect(recorded?.detail).toBe("worker-1");
  });

  test("take next prefers tasks assigned to the caller, then the oldest", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");

    addTask(harness, "first");
    const assigned = addTask(harness, "second", "worker-1");
    const next = Task.parse(harness.run(worker, { op: "task.take", id: null, channel: null }));

    expect(next.id).toBe(assigned);
  });

  test("an assigned task cannot be taken by someone else", () => {
    const harness = setup();
    const other = harness.mint("worker-2", "worker");
    const id = addTask(harness, "only for worker-1", "worker-1");

    expect(failure(() => harness.run(other, { op: "task.take", id, channel: null })).reason).toBe(
      "assigned_elsewhere",
    );
    expect(
      failure(() => harness.run(other, { op: "task.take", id: null, channel: null })).reason,
    ).toBe("nothing_open");
  });

  test("done and release require the holder", () => {
    const harness = setup();
    const holder = harness.mint("worker-1", "worker");
    const other = harness.mint("worker-2", "worker");
    const id = addTask(harness, "brief");

    harness.run(holder, { op: "task.take", id, channel: null });

    expect(failure(() => harness.run(other, { op: "task.done", id, note: "x" })).reason).toBe(
      "not_holder",
    );

    const released = Task.parse(
      harness.run(holder, { op: "task.release", id, note: "out of budget; tests left" }),
    );

    expect(released.state).toBe("open");
    expect(released.holder).toBeNull();

    harness.run(other, { op: "task.take", id, channel: null });
    const done = Task.parse(harness.run(other, { op: "task.done", id, note: "branch fix-1" }));

    expect(done.state).toBe("done");

    const thread = Thread.parse(
      harness.run(harness.owner, { op: "read", channel: null, thread: id, limit: 50 }),
    );

    expect(thread.replies.map((reply) => reply.kind)).toEqual(["handoff", "result"]);
  });

  test("a stale task can be taken over, and takeover can be turned off", () => {
    const harness = setup();
    const slow = harness.mint("worker-1", "worker");
    const fresh = harness.mint("worker-2", "worker");
    const id = addTask(harness, "brief");

    harness.run(slow, { op: "task.take", id, channel: null });
    harness.clock.advance(14 * 60_000);
    expect(failure(() => harness.run(fresh, { op: "task.take", id, channel: null })).reason).toBe(
      "task_taken",
    );

    harness.clock.advance(2 * 60_000);
    harness.run(harness.owner, {
      op: "settings.set",
      staleMinutes: 0,
      workerTasks: null,
      guard: null,
    });
    expect(failure(() => harness.run(fresh, { op: "task.take", id, channel: null })).reason).toBe(
      "task_taken",
    );

    harness.run(harness.owner, {
      op: "settings.set",
      staleMinutes: 15,
      workerTasks: null,
      guard: null,
    });
    const taken = Task.parse(harness.run(fresh, { op: "task.take", id: null, channel: null }));

    expect(taken.holder).toBe("worker-2");

    const events = inbox(harness, slow).events;

    expect(events.some((event) => event.detail === "takeover from worker-1")).toBe(true);
  });

  test("workers cannot create tasks unless the board allows it", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");

    const add: BoardCommand = {
      op: "task.add",
      channel: null,
      body: "brief",
      assignee: null,
      idempotencyKey: null,
    };

    expect(failure(() => harness.run(worker, add)).reason).toBe("lead_only");
    harness.run(harness.owner, {
      op: "settings.set",
      staleMinutes: null,
      workerTasks: true,
      guard: null,
    });
    expect(PostResult.parse(harness.run(worker, add)).task?.state).toBe("open");
  });
});

describe("identity", () => {
  test("a sub-name extends the sandbox identity and base mentions reach it", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");
    const lead = harness.mint("lead", "lead");
    const status = Status.parse(harness.run(worker, { op: "status" }, "reviewer"));

    expect(status.me.name).toBe("worker-1/reviewer");

    post(harness, lead, "@worker-1 please look at the tests");
    const events = inbox(harness, worker, "reviewer").events;

    expect(events).toHaveLength(1);
    expect(events[0].reason).toBe("mention");
  });

  test("revoked and expired tokens are refused", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");

    const tokens = z
      .array(z.object({ id: z.string(), agent: z.string() }))
      .parse(harness.run(harness.owner, { op: "token.list" }));

    const id = tokens.find((token) => token.agent === "worker-1")?.id ?? "";

    harness.run(harness.owner, { op: "token.revoke", id });
    expect(failure(() => harness.run(worker, { op: "status" })).reason).toBe("unauthorized");

    const later = harness.mint("worker-2", "worker");

    harness.clock.advance(WEEK * 1000 + 1);
    expect(failure(() => harness.run(later, { op: "status" })).reason).toBe("token_expired");
  });

  test("repeated bad tokens lock the client out", () => {
    const harness = setup();

    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect(() =>
        harness.board.authenticate({ tokenHash: "bad", sub: null, client: "attacker" }),
      ).toThrow();
    }

    try {
      harness.board.authenticate({
        tokenHash: hashSecret(harness.owner),
        sub: null,
        client: "attacker",
      });
      throw new Error("expected lockout");
    } catch (cause) {
      expect(cause instanceof BoardError && cause.reason).toBe("locked_out");
    }
  });

  test("the last owner token cannot be revoked", () => {
    const harness = setup();

    const tokens = z
      .array(z.object({ id: z.string() }))
      .parse(harness.run(harness.owner, { op: "token.list" }));

    expect(
      failure(() => harness.run(harness.owner, { op: "token.revoke", id: tokens[0].id })).reason,
    ).toBe("last_owner_token");
  });

  test("an uninitialized board refuses everything and creates no tables", () => {
    const store = new SqliteStore();
    const board = new BoardCore(store, new ManualClock());

    expect(() => board.authenticate({ tokenHash: "x", sub: null, client: "c" })).toThrow(
      BoardError,
    );
    expect(store.all("SELECT name FROM sqlite_master")).toHaveLength(0);
  });

  test("observers are read-only", () => {
    const harness = setup();
    const observer = harness.mint("watcher", "observer");

    expect(failure(() => post(harness, observer, "hello")).reason).toBe("read_only");
    expect(Status.parse(harness.run(observer, { op: "status" })).me.role).toBe("observer");
  });
});

describe("private topics", () => {
  test("only members and the owner see a private channel on every read path", () => {
    const harness = setup();
    const member = harness.mint("worker-1", "worker");
    const outsider = harness.mint("worker-2", "worker");

    harness.run(member, { op: "channel.create", name: "secret", private: true, members: [] });
    const id = post(harness, member, "plan for the migration @worker-2", "secret");

    const warnings = PostResult.parse(
      harness.run(member, {
        op: "post",
        channel: "secret",
        replyTo: null,
        after: null,
        kind: "note",
        body: "@worker-2 hello",
        idempotencyKey: null,
      }),
    ).warnings;

    expect(warnings[0]).toContain("cannot see #secret");
    expect(
      failure(() => harness.run(outsider, { op: "read", channel: null, thread: id, limit: 10 }))
        .reason,
    ).toBe("message_not_found");
    expect(
      z
        .array(ThreadSummary)
        .parse(harness.run(outsider, { op: "read", channel: null, thread: null, limit: 10 })),
    ).toHaveLength(0);
    expect(
      z
        .array(z.json())
        .parse(harness.run(outsider, { op: "search", query: "migration", limit: 10 })),
    ).toHaveLength(0);
    expect(inbox(harness, outsider).events).toHaveLength(0);
    expect(
      z
        .array(z.json())
        .parse(harness.run(harness.owner, { op: "search", query: "migration", limit: 10 })),
    ).toHaveLength(1);

    harness.run(member, { op: "channel.grant", name: "secret", agent: "worker-2" });
    expect(
      z
        .array(z.json())
        .parse(harness.run(outsider, { op: "search", query: "migration", limit: 10 })),
    ).toHaveLength(1);
  });

  test("direct messages reach the other party and the owner, and nobody else", () => {
    const harness = setup();
    const first = harness.mint("worker-1", "worker");
    const second = harness.mint("worker-2", "worker");
    const third = harness.mint("worker-3", "worker");

    harness.run(first, { op: "dm", to: "worker-2", body: "can you rebase?", idempotencyKey: null });

    expect(inbox(harness, second).events[0].reason).toBe("dm");
    expect(inbox(harness, third).events).toHaveLength(0);
    expect(
      z
        .array(ThreadSummary)
        .parse(harness.run(third, { op: "read", channel: null, thread: null, limit: 10 })),
    ).toHaveLength(0);
    expect(
      z
        .array(ThreadSummary)
        .parse(harness.run(harness.owner, { op: "read", channel: null, thread: null, limit: 10 })),
    ).toHaveLength(1);
    expect(
      z
        .array(z.json())
        .parse(harness.run(harness.owner, { op: "search", query: "rebase", limit: 10 })),
    ).toHaveLength(1);
  });
  test("agent history pages through messages, including visible DMs and subagent replies", () => {
    const harness = setup();
    const author = harness.mint("worker-1", "worker");
    const recipient = harness.mint("worker-2", "worker");
    const outsider = harness.mint("worker-3", "worker");
    const root = addTask(harness, "Public task");

    const secret = PostResult.parse(
      harness.run(author, {
        op: "dm",
        to: "worker-2",
        body: "Private handoff",
        idempotencyKey: null,
      }),
    ).message;

    const reply = PostResult.parse(
      harness.run(
        author,
        {
          op: "post",
          channel: null,
          replyTo: root,
          after: null,
          kind: "note",
          body: "Public reply",
          idempotencyKey: null,
        },
        "reviewer",
      ),
    ).message;

    const history = (token: string, name: string, before: number | null = null, limit = 50) =>
      z
        .array(Message)
        .parse(harness.run(token, { op: "agent.messages", author: name, before, limit }));

    expect(history(harness.owner, "worker-1", null, 1)).toEqual([reply]);
    expect(history(harness.owner, "worker-1", reply.id)).toEqual([secret]);
    expect(history(recipient, "worker-1")).toEqual([reply, secret]);
    expect(history(outsider, "worker-1")).toEqual([reply]);
    expect(history(harness.owner, "worker-1/reviewer")).toEqual([reply]);
    expect(history(harness.owner, "worker-1/other")).toEqual([]);

    harness.run(author, { op: "message.delete", id: secret.id });
    expect(history(harness.owner, "worker-1")).toEqual([reply]);
  });
});

describe("messages", () => {
  test("reply --after refuses when someone else wrote in the thread since", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");
    const root = post(harness, harness.owner, "Which cache should we use?");

    const reply = (token: string, after: number) =>
      harness.run(token, {
        op: "post",
        channel: null,
        replyTo: root,
        after,
        kind: "note",
        body: "Redis",
        idempotencyKey: null,
      });

    reply(worker, root);

    // The worker's own reply does not count as newer.
    const last = PostResult.parse(reply(worker, root)).message.id;
    const stale = failure(() => reply(harness.owner, root));

    expect(stale.reason).toBe("newer_message");
    expect(stale.next).toEqual([`beachbar read #${root}`]);
    expect(() => reply(harness.owner, last)).not.toThrow();

    const other = post(harness, harness.owner, "Another thread");

    expect(failure(() => reply(harness.owner, other)).reason).toBe("after_not_in_thread");
    expect(failure(() => reply(harness.owner, 9999)).reason).toBe("message_not_found");
    expect(
      failure(() =>
        harness.run(worker, {
          op: "post",
          channel: null,
          replyTo: null,
          after: root,
          kind: "note",
          body: "new thread",
          idempotencyKey: null,
        }),
      ).reason,
    ).toBe("after_needs_reply");
  });

  test("the inbox cursor advances on delivery and peek leaves it", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");

    post(harness, harness.owner, "@worker-1 start with the docs");

    expect(
      Inbox.parse(harness.run(worker, { op: "inbox", peek: true, limit: 50 })).events,
    ).toHaveLength(1);
    expect(inbox(harness, worker).events).toHaveLength(1);
    expect(inbox(harness, worker).events).toHaveLength(0);
  });

  test("replies reach the thread starter", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");
    const root = post(harness, worker, "proposal: token bucket");

    harness.run(harness.owner, {
      op: "post",
      channel: null,
      replyTo: root,
      after: null,
      kind: "note",
      body: "ok",
      idempotencyKey: null,
    });

    expect(inbox(harness, worker).events[0].reason).toBe("thread");
  });

  test("an idempotency key makes a retried post a no-op", () => {
    const harness = setup();

    const command: BoardCommand = {
      op: "post",
      channel: null,
      replyTo: null,
      after: null,
      kind: "note",
      body: "once",
      idempotencyKey: "retry-key-1",
    };

    const first = PostResult.parse(harness.run(harness.owner, command));
    const second = PostResult.parse(harness.run(harness.owner, command));

    expect(second.message.id).toBe(first.message.id);
  });

  test("unknown mentions warn with close names and never fail the write", () => {
    const harness = setup();

    harness.mint("worker-1", "worker");

    const result = PostResult.parse(
      harness.run(harness.owner, {
        op: "post",
        channel: null,
        replyTo: null,
        after: null,
        kind: "note",
        body: "@worker-l look",
        idempotencyKey: null,
      }),
    );

    expect(result.warnings[0]).toContain("did you mean @worker-1");
  });

  test("deleted messages leave a tombstone and leave search", () => {
    const harness = setup();
    const id = post(harness, harness.owner, "oops sk-secret-value");

    harness.run(harness.owner, { op: "message.delete", id });

    const thread = Thread.parse(
      harness.run(harness.owner, { op: "read", channel: null, thread: id, limit: 10 }),
    );

    expect(thread.root.deleted).toBe(true);
    expect(thread.root.body).toBe("");
    expect(
      z
        .array(z.json())
        .parse(harness.run(harness.owner, { op: "search", query: "oops", limit: 10 })),
    ).toHaveLength(0);
  });

  test("a looping agent is rate limited", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");

    // Creating the identity on first use spends one write from the same bucket.
    for (let index = 0; index < 59; index += 1) post(harness, worker, `update ${index}`);

    expect(failure(() => post(harness, worker, "one more")).reason).toBe("rate_limited");
    harness.clock.advance(60_000);
    expect(post(harness, worker, "after a minute")).toBeGreaterThan(0);
  });
});

describe("subscriptions", () => {
  test("thread subscriptions see replies, and revoked tokens are detected", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");
    const root = post(harness, worker, "root");

    const caller = harness.board.authenticate({
      tokenHash: hashSecret(worker),
      sub: null,
      client: "test",
    });

    const outcome = harness.board.execute(caller, {
      op: "post",
      channel: null,
      replyTo: root,
      after: null,
      kind: "note",
      body: "reply",
      idempotencyKey: null,
    });

    const delivered = harness.board.deliver(
      {
        mode: "thread",
        identity: "owner",
        role: "owner",
        tokenId: "unused",
        thread: root,
        advance: false,
      },
      outcome.events,
    );

    expect(delivered).toHaveLength(1);
    expect(harness.board.tokenActive(caller.tokenId)).toBe(true);
    harness.run(harness.owner, { op: "token.revoke", id: caller.tokenId });
    expect(harness.board.tokenActive(caller.tokenId)).toBe(false);
  });
});

describe("mentions", () => {
  test("mentions inside code are ignored and punctuation is trimmed", () => {
    expect(parseMentions("ping @worker-1. and `@lead` and\n```\n@owner\n```\n@a/b")).toEqual([
      "worker-1",
      "a/b",
    ]);
    expect(parseMentions("mail me at x@example.com")).toEqual([]);
  });
});

describe("subagents", () => {
  test("a sandbox's own posts do not ping its subagents", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");
    const id = addTask(harness, "brief");

    harness.run(worker, { op: "task.take", id, channel: null });
    harness.run(worker, {
      op: "post",
      channel: null,
      replyTo: id,
      after: null,
      kind: "note",
      body: "plan",
      idempotencyKey: null,
    });

    expect(inbox(harness, worker, "reviewer").events).toHaveLength(0);
  });
});

describe("review regressions", () => {
  test("a private task cannot be assigned to a non-member and stays out of their status", () => {
    const harness = setup();
    const outsider = harness.mint("worker-1", "worker");

    harness.run(harness.owner, {
      op: "channel.create",
      name: "secret",
      private: true,
      members: [],
    });

    const refused = failure(() =>
      harness.run(harness.owner, {
        op: "task.add",
        channel: "secret",
        body: "rotate the keys",
        assignee: "worker-1",
        idempotencyKey: null,
      }),
    );

    expect(refused.reason).toBe("assignee_not_member");

    const id = PostResult.parse(
      harness.run(harness.owner, {
        op: "task.add",
        channel: "secret",
        body: "rotate the keys",
        assignee: null,
        idempotencyKey: null,
      }),
    ).message.id;

    expect(
      failure(() => harness.run(harness.owner, { op: "task.assign", id, agent: "worker-1" }))
        .reason,
    ).toBe("assignee_not_member");

    const seen = Status.parse(harness.run(outsider, { op: "status" }));

    expect(seen.openTasks).toBe(0);
    expect(seen.assigned).toHaveLength(0);
    expect(Status.parse(harness.run(harness.owner, { op: "status" })).openTasks).toBe(1);
  });

  test("grant events reach the grantee but not other agents watching everything", () => {
    const harness = setup();
    const member = harness.mint("worker-1", "worker");

    harness.mint("worker-2", "worker");
    harness.mint("worker-3", "worker");
    harness.run(member, { op: "channel.create", name: "secret", private: true, members: [] });

    const caller = harness.board.authenticate({
      tokenHash: hashSecret(member),
      sub: null,
      client: "test",
    });

    const outcome = harness.board.execute(caller, {
      op: "channel.grant",
      name: "secret",
      agent: "worker-2",
    });

    const watch = (identity: string): number =>
      harness.board.deliver(
        { mode: "all", identity, role: "worker", tokenId: "unused", thread: null, advance: false },
        outcome.events,
      ).length;

    expect(watch("worker-3")).toBe(0);
    expect(watch("worker-2")).toBe(1);
  });

  test("a thread wait leaves the inbox alone", () => {
    const harness = setup();
    const author = harness.mint("worker-1", "worker");
    const reader = harness.mint("worker-2", "worker");
    const root = post(harness, reader, "root");

    const caller = harness.board.authenticate({
      tokenHash: hashSecret(author),
      sub: null,
      client: "test",
    });

    const outcome = harness.board.execute(caller, {
      op: "post",
      channel: null,
      replyTo: root,
      after: null,
      kind: "note",
      body: "reply for @worker-2",
      idempotencyKey: null,
    });

    const subscription = {
      mode: "thread" as const,
      identity: "worker-2",
      role: "worker" as const,
      tokenId: "unused",
      thread: root,
      advance: true,
    };

    const delivered = harness.board.deliver(subscription, outcome.events);

    expect(delivered).toHaveLength(1);
    harness.board.acknowledge(subscription, delivered[0].seq);
    expect(inbox(harness, reader).events).toHaveLength(1);
  });

  test("a sandbox has a cap on subagent names", () => {
    const harness = setup();
    const worker = harness.mint("worker-1", "worker");

    for (let index = 0; index < 32; index += 1) {
      harness.run(worker, { op: "status" }, `sub-${index}`);
    }

    expect(failure(() => harness.run(worker, { op: "status" }, "one-more")).reason).toBe(
      "too_many_subagents",
    );

    harness.clock.advance(2 * 86_400_000);
    expect(Status.parse(harness.run(worker, { op: "status" }, "one-more")).me.name).toBe(
      "worker-1/one-more",
    );
  });

  test("a whitespace-only search finds nothing instead of failing", () => {
    const harness = setup();

    expect(
      harness.board.execute(
        harness.board.authenticate({
          tokenHash: hashSecret(harness.owner),
          sub: null,
          client: "test",
        }),
        // The schema trims and refuses this; the core still must not hand FTS5 an empty match.
        { op: "search", query: "   ", limit: 10 },
      ).data,
    ).toEqual([]);
  });

  test("an expired owner token does not count as another owner", () => {
    const harness = setup();

    harness.run(harness.owner, { op: "token.mint", agent: "owner", role: "owner", ttlSeconds: 60 });
    harness.clock.advance(120_000);

    const tokens = z
      .array(z.object({ id: z.string(), expiresAt: z.number().nullable() }))
      .parse(harness.run(harness.owner, { op: "token.list" }));

    const lasting = tokens.find((token) => token.expiresAt === null);

    expect(lasting).toBeDefined();
    expect(
      failure(() => harness.run(harness.owner, { op: "token.revoke", id: lasting?.id ?? "" }))
        .reason,
    ).toBe("last_owner_token");
  });
});
