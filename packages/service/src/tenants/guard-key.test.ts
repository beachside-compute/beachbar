import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import type { BoardCommand } from "@beachside-internal/beachbar-protocol";

import { OPENROUTER } from "../content-guard";
import type { AllowanceGrant, MeteringPolicy } from "../core/allowance";
import { billingPeriod } from "../core/billing-period";
import { BoardCore } from "../core/board";
import { hashSecret } from "../core/crypto";
import { ManualClock, SqliteStore } from "../testing/sqlite-store";
import {
  type GuardKey,
  guardFromTenantKey,
  loadGuardKey,
  openGuardKey,
  sealGuardKey,
  storeGuardKey,
} from "./guard-key";

test("sealed tenant keys authenticate the root, tenant and provider and persist without plaintext", async () => {
  const root = randomBytes(32).toString("base64url");
  const key: GuardKey = { provider: "typesafe", apiKey: randomBytes(32).toString("base64url") };
  const store = new SqliteStore();

  try {
    expect(loadGuardKey(store)).toBeNull();
    const sealed = await sealGuardKey(key, "tenantaa", root);
    const resealed = await sealGuardKey(key, "tenantaa", root);
    expect(sealed.nonce === resealed.nonce).toBe(false);
    storeGuardKey(store, sealed);

    const stored = loadGuardKey(store);

    if (stored === null) throw new Error("Expected a stored envelope");

    expect(JSON.stringify(stored).includes(key.apiKey)).toBe(false);
    expect(JSON.stringify(stored).includes(root)).toBe(false);
    expect((await openGuardKey(stored, "tenantaa", root))?.apiKey === key.apiKey).toBe(true);
    expect((await openGuardKey(stored, "tenantbb", root)) === null).toBe(true);
    expect((await openGuardKey(stored, "tenantaa", undefined)) === null).toBe(true);
    expect(
      (await openGuardKey({ ...stored, provider: "openrouter" }, "tenantaa", root)) === null,
    ).toBe(true);

    const first = stored.ciphertext.startsWith("A") ? "B" : "A";
    const tampered = { ...stored, ciphertext: first + stored.ciphertext.slice(1) };

    expect((await openGuardKey(tampered, "tenantaa", root)) === null).toBe(true);
    storeGuardKey(store, null);
    expect(loadGuardKey(store)).toBeNull();
  } finally {
    store.db.close();
  }
});

test("a hosted guard discovers the tenant model before admission and leaves operator quota untouched", async () => {
  const store = new SqliteStore();
  const clock = new ManualClock();
  const period = billingPeriod(0, clock.now());
  const board = new BoardCore(store, clock);
  const ownerToken = board.init("b_guard", "guard", "owner").token;

  const owner = board.authenticate({
    tokenHash: hashSecret(ownerToken),
    sub: null,
    client: "fixture",
  });

  const policy: MeteringPolicy = { kind: "hosted" };

  const post: BoardCommand = {
    op: "post",
    body: "ordinary board message",
    channel: null,
    replyTo: null,
    after: null,
    kind: "note",
    idempotencyKey: null,
  };

  const grant: AllowanceGrant = {
    dimension: "messages",
    period,
    plan: {
      messages: null,
      reads: null,
      guardChecks: 0,
      retentionDays: null,
      boards: null,
      cycleAnchor: 0,
    },
    entitlement: null,
    revision: 1,
    planRevision: 1,
    exhausted: false,
  };

  try {
    board.execute(owner, {
      op: "settings.set",
      staleMinutes: null,
      workerTasks: null,
      guard: { mode: "enforce", checks: ["injection"], onError: "block", threshold: null },
    });

    const discovery = { policy, operatorModel: true, resolveTenantModel: true };
    expect(board.runMetered(owner, post, discovery)).toMatchObject({
      allowance: { dimension: "messages" },
    });
    expect(board.runMetered(owner, post, { ...discovery, grant })).toEqual({ tenantGuard: true });

    const admitted = board.runMetered(owner, post, { policy, operatorModel: false });

    if (!("guard" in admitted)) throw new Error("Expected guard approval request");

    expect(admitted.guard.useOperatorModel).toBe(false);
    const key: GuardKey = { provider: "openrouter", apiKey: randomBytes(32).toString("base64url") };

    const checker = guardFromTenantKey(key, async (url, init) => {
      expect(url).toBe(OPENROUTER.url);
      expect(new Headers(init.headers).get("Authorization") === `Bearer ${key.apiKey}`).toBe(true);

      return Response.json({ model: "fixture", answers: { injection: { type: "noul", noul: 0 } } });
    });

    const verdict = await checker.check(admitted.guard.text, admitted.guard.guard.checks);
    const written = board.runMetered(owner, post, { policy, operatorModel: false, verdict });
    expect("data" in written).toBe(true);
    expect(board.usageReport(policy, period).totals).toEqual({
      messages: 1,
      reads: 0,
      guardChecks: 0,
    });
  } finally {
    store.db.close();
  }
});
