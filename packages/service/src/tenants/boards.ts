import type { BoardInfo } from "@beachside-internal/beachbar-protocol";

import type { Result } from "../board-object";
import { CALENDAR_MONTH_ANCHOR } from "../core/billing-period";
import { randomId } from "../core/crypto";
import type { Tenant } from "./resolve";
import { usageWindow } from "./usage-report";

/** Removes a board, keeping its usage for the period on the registry so totals never drop. */
export async function deleteBoard(
  tenant: Tenant,
  key: string,
): Promise<Result<{ id: string; deleted: true }>> {
  const index = tenant.registry;
  const found = await index.findForDeletion(key);

  if (!found.ok) return found;

  const { id, initializeUntil } = found.data;
  const board = tenant.board(id);

  if (!(await index.isRetired(id))) {
    const window = await usageWindow(tenant);

    if (!window.ok) return window;

    const snapshot = await board.freezeForDeletion(
      window.data.policy,
      window.data.plan?.cycleAnchor ?? CALENDAR_MONTH_ANCHOR,
      initializeUntil,
    );

    if (!snapshot.ok) return snapshot;

    if (snapshot.data !== null) {
      const saved = await index.retireBoard(id, snapshot.data);

      if (!saved.ok) return saved;
    }
  }

  const destroyed = await board.destroy(initializeUntil);

  if (!destroyed.ok) return destroyed;

  const removed = await index.remove(id);

  return removed.ok ? { ok: true, data: { id, deleted: true } } : removed;
}

export async function archiveBoard(tenant: Tenant, key: string): Promise<Result<BoardInfo>> {
  const found = await tenant.registry.find(key);

  if (!found.ok) return found;

  const archived = await tenant.board(found.data.id).archive();

  if (!archived.ok) return archived;

  await tenant.registry.markArchived(found.data.id);

  return await tenant.registry.find(found.data.id);
}

async function reclaimReservations(tenant: Tenant, name: string): Promise<Result<null>> {
  const index = tenant.registry;
  const expired = await index.expiredReservations(name);

  if (!expired.ok) return expired;

  for (const entry of expired.data) {
    const destroyed = await tenant.board(entry.id).destroy(entry.initializeUntil);

    if (!destroyed.ok) return destroyed;

    const removed = await index.forgetReservation(entry.id);

    if (!removed.ok) return removed;
  }

  return { ok: true, data: null };
}

/** Creates a hosted board. Its owner is recorded as the creator; no owner token is minted. */
export async function createHostedBoard(
  tenant: Tenant,
  name: string,
  owner: string,
): Promise<Result<BoardInfo>> {
  const index = tenant.registry;
  const reclaimed = await reclaimReservations(tenant, name);

  if (!reclaimed.ok) return reclaimed;

  const id = randomId("b_", 20);
  const reserved = await index.reserveBoard(id, name);

  if (!reserved.ok) return reserved;

  const created = await tenant.board(id).create(id, name, owner, reserved.data.initializeUntil);

  if (!created.ok) return created;

  return await index.publishBoard(id);
}
