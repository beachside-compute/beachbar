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
