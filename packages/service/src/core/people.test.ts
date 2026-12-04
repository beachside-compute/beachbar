import { describe, expect, test } from "bun:test";

import { Agent, BoardError, MintedToken, TokenInfo } from "@beachside-internal/beachbar-protocol";
import { z } from "zod";

import { ManualClock, SqliteStore } from "../testing/sqlite-store";
import { BoardCore } from "./board";
import { hashSecret } from "./crypto";

const DAY = 86_400;

function hosted() {
  const store = new SqliteStore();
  const clock = new ManualClock();
  const board = new BoardCore(store, clock);
  const minted = board.init("b_hosted", "hosted", "u.alice", "tenantaa");

  return { board, clock, minted };
}

function refusal(work: () => void): string {
  try {
    work();
  } catch (cause) {
    if (cause instanceof BoardError) return cause.reason;

    throw cause;
  }

  throw new Error("expected a BoardError");
}

function agents(board: BoardCore, as: Parameters<BoardCore["authenticate"]>[0]) {
  return z.array(Agent).parse(board.execute(board.authenticate(as), { op: "agents" }).data);
}

const alice = { actor: { name: "u.alice", role: "owner" as const }, sub: null, client: "test" };

describe("people on hosted boards", () => {
  test("a hosted board has no owner token; people come in as verified actors", () => {
    const { board, minted } = hosted();

    expect(minted).toBeNull();
    expect(agents(board, alice)).toMatchObject([{ name: "u.alice", kind: "human", role: "owner" }]);
  });

  test("an actor must be a person, and takes no sub-name", () => {
    const { board } = hosted();

    expect(
      refusal(() => board.authenticate({ ...alice, actor: { name: "worker", role: "owner" } })),
    ).toBe("unauthorized");
    expect(refusal(() => board.authenticate({ ...alice, sub: "helper" }))).toBe("unauthorized");
  });

  test("agents cannot take a u. name, and people are minted only by the platform", () => {
    const { board } = hosted();
    const owner = board.authenticate(alice);

    expect(
      refusal(() =>
        board.execute(owner, { op: "token.mint", agent: "u.bob", role: "worker", ttlSeconds: DAY }),
      ),
    ).toBe("reserved_agent_name");

    const person = board.mintTrusted(
      { agent: "u.bob", role: "observer", ttlSeconds: 3600, sandboxId: null },
      "platform",
    );

    expect(person.token.agent).toBe("u.bob");
    expect(
      refusal(() =>
        board.mintTrusted(
          { agent: "u.carol", role: "owner", ttlSeconds: null, sandboxId: null },
          "admin",
        ),
      ),
    ).toBe("reserved_agent_name");
  });

  test("tokens carry their sandbox, and revoking the last one shows the agent away at once", () => {
    const { board } = hosted();

    const sandbox = board.mintTrusted(
      { agent: "worker-1", role: "worker", ttlSeconds: DAY, sandboxId: "sbx_123" },
      "platform",
    ).token;

    expect(MintedToken.parse(sandbox).sandboxId).toBe("sbx_123");

    board.authenticate({ tokenHash: hashSecret(sandbox.token), sub: "reviewer", client: "test" });
    board.authenticate({ tokenHash: hashSecret(sandbox.token), sub: null, client: "test" });

    const online = agents(board, alice).filter((agent) => agent.name.startsWith("worker-1"));

    expect(online.map((agent) => agent.presence)).toEqual(["online", "online"]);
    expect(z.array(TokenInfo).parse(board.platformTokens())).toMatchObject([
      { id: sandbox.id, sandboxId: "sbx_123", revokedAt: null },
    ]);

    const revoked = board.revokeTrusted(sandbox.id);

    expect(revoked.token.revokedAt).not.toBeNull();
    expect(revoked.token.sandboxId).toBe("sbx_123");
    expect(revoked.events).toHaveLength(1);

    const away = agents(board, alice).filter((agent) => agent.name.startsWith("worker-1"));

    expect(away.map((agent) => agent.presence)).toEqual(["away", "away"]);
  });

  test("a hosted board may revoke its only owner token, since owners sign in", () => {
    const { board } = hosted();

    const owner = board.mintTrusted(
      { agent: "lead", role: "owner", ttlSeconds: DAY, sandboxId: null },
      "platform",
    ).token;

    expect(board.revokeTrusted(owner.id).token.revokedAt).not.toBeNull();
  });

  test("self-hosted boards keep their owner token and the u. namespace stays reserved", () => {
    const board = new BoardCore(new SqliteStore(), new ManualClock());

    expect(refusal(() => board.init("b_self", "self", "u.owner"))).toBe("reserved_agent_name");
    expect(board.init("b_self", "self", "owner").agent).toBe("owner");
  });

  test("a board's activity lists who is around and counts tasks", () => {
    const { board, clock } = hosted();
    const owner = board.authenticate(alice);

    board.execute(owner, {
      op: "task.add",
      channel: null,
      body: "write the note",
      assignee: null,
      idempotencyKey: null,
    });

    expect(board.activity()).toMatchObject({
      present: [{ name: "u.alice", kind: "human", presence: "online" }],
      tasks: { open: 1, taken: 0, done: 0 },
      lastActivityAt: clock.now(),
    });

    clock.advance(16 * 60_000);

    expect(board.activity().present).toEqual([]);
  });
});

describe("people from the platform", () => {
  test("they can get direct messages, mentions and tasks in private channels", () => {
    const { board } = hosted();

    board.authenticate(alice);

    const bob = board.authenticate({ ...alice, actor: { name: "u.bob", role: "observer" } });

    const worker = board.mintTrusted(
      { agent: "worker-1", role: "lead", ttlSeconds: DAY, sandboxId: null },
      "platform",
    ).token;

    const agent = board.authenticate({
      tokenHash: hashSecret(worker.token),
      sub: null,
      client: "test",
    });

    board.execute(agent, { op: "dm", to: "u.alice", body: "hello", idempotencyKey: null });
    board.execute(agent, { op: "channel.create", name: "inner", private: true, members: [] });
    board.execute(agent, {
      op: "task.add",
      channel: "inner",
      body: "for alice",
      assignee: "u.alice",
      idempotencyKey: null,
    });

    expect(
      refusal(() =>
        board.execute(agent, {
          op: "task.add",
          channel: null,
          body: "for bob",
          assignee: "u.bob",
          idempotencyKey: null,
        }),
      ),
    ).toBe("assignee_read_only");
    expect(bob.role).toBe("observer");
  });
});

describe("older boards", () => {
  test("a board from before people and sandbox ids upgrades on its first call", () => {
    const store = new SqliteStore();
    const clock = new ManualClock();
    const owner = new BoardCore(store, clock).init("b_older", "older", "owner");

    store.script(`
      ALTER TABLE agents DROP COLUMN kind;
      ALTER TABLE tokens DROP COLUMN sandbox_id;
      UPDATE meta SET v = '2' WHERE k = 'schema_version';
    `);

    // Unmetered commands never touch the meter, which used to be the only place that upgraded.
    const board = new BoardCore(store, clock);

    const caller = board.authenticate({
      tokenHash: hashSecret(owner.token),
      sub: null,
      client: "test",
    });

    expect(z.array(Agent).parse(board.execute(caller, { op: "agents" }).data)).toMatchObject([
      { name: "owner", kind: "agent" },
    ]);
  });
});

describe("hosted plans", () => {
  test("a plan pushed by the platform applies at once, and an older one never replaces it", () => {
    const { board } = hosted();

    const caps = {
      messages: 2000,
      reads: 100_000,
      guardChecks: 0,
      boards: 2,
      cycleAnchor: 0,
    };

    board.applyPlan({ ...caps, retentionDays: 7 }, 3);
    board.applyPlan({ ...caps, retentionDays: 90 }, 2);

    expect(board.retentionDays({ kind: "hosted" })).toBe(7);
  });
});

describe("hosted token rules", () => {
  test("hosted tokens must expire, people have no sub-names, and u. alone is no person", () => {
    const { board } = hosted();
    const owner = board.authenticate(alice);

    expect(
      refusal(() =>
        board.execute(owner, {
          op: "token.mint",
          agent: "helper",
          role: "worker",
          ttlSeconds: null,
        }),
      ),
    ).toBe("expiry_required");

    const person = board.mintTrusted(
      { agent: "u.bob", role: "observer", ttlSeconds: 3600, sandboxId: null },
      "platform",
    ).token;

    expect(
      refusal(() =>
        board.authenticate({ tokenHash: hashSecret(person.token), sub: "helper", client: "test" }),
      ),
    ).toBe("unauthorized");
    expect(
      refusal(() => board.authenticate({ ...alice, actor: { name: "u.", role: "owner" } })),
    ).toBe("unauthorized");
  });
});
