import { BoardError, SelfHostLimits, WS_TOKEN_PREFIX } from "@beachside-internal/beachbar-protocol";

import type { BoardObject, Result } from "../board-object";
import { type ContentGuard, PatternGuard, guardFromEnv } from "../content-guard";
import type { MeteringPolicy } from "../core/allowance";
import { CALENDAR_MONTH_ANCHOR } from "../core/billing-period";
import { secretsEqual } from "../core/crypto";
import { type Env, boardObjectName, registryObjectName } from "../env";
import type { RegistryObject } from "../registry-object";
import { type GuardKey, guardFromTenantKey, openGuardKey, sealGuardKey } from "./guard-key";
import { hostedMode } from "./hosts";
import { defaultTenant, tenantId } from "./identity";

const active = new WeakMap<Env["DIRECTORY"], Map<string, number>>();
const inactive = new WeakMap<Env["DIRECTORY"], Map<string, number>>();
const CACHE_SIZE = 1024;

export interface Tenant {
  id: string;
  registry: DurableObjectStub<RegistryObject>;
  board(id: string): DurableObjectStub<BoardObject>;
  requireAdmin(request: Request): Promise<void>;
  guard(): ContentGuard;
  tenantGuard(): Promise<ContentGuard | null>;
  setGuardKey(key: GuardKey | null): Promise<Result<null>>;
  metering(): MeteringPolicy;
}

export function bearer(request: Request): string | null {
  const header = request.headers.get("Authorization");

  if (header !== null && header.startsWith("Bearer ")) return header.slice(7).trim();

  for (const offered of (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",")) {
    const value = offered.trim();

    if (value.startsWith(WS_TOKEN_PREFIX)) return value.slice(WS_TOKEN_PREFIX.length);
  }

  return null;
}

function requireDefaultAdmin(request: Request, env: Env): void {
  const configured = env.BEACHBAR_ADMIN_KEY;

  if (configured === undefined || configured.length < 24) {
    throw new BoardError(
      "UNAVAILABLE",
      "admin_key_missing",
      "This deployment has no admin key of at least 24 characters.",
      ["wrangler secret put BEACHBAR_ADMIN_KEY"],
    );
  }

  const offered = bearer(request);

  if (offered === null || !secretsEqual(offered, configured)) {
    throw new BoardError("UNAUTHORIZED", "admin_unauthorized", "The admin key is not valid.", [
      "beachbar login",
    ]);
  }
}

export function tenantDirectory(env: Env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("tenant-directory"));
}

export function invalidateActive(env: Env, id: string): void {
  active.get(env.DIRECTORY)?.delete(id);
  inactive.get(env.DIRECTORY)?.delete(id);
}

async function isActive(env: Env, id: string): Promise<boolean> {
  const now = Date.now();

  if ((active.get(env.DIRECTORY)?.get(id) ?? 0) > now) return true;

  if ((inactive.get(env.DIRECTORY)?.get(id) ?? 0) > now) return false;

  const found = await tenantDirectory(env).active(id);
  const state = found ? active : inactive;
  const entries = state.get(env.DIRECTORY) ?? new Map<string, number>();

  invalidateActive(env, id);

  if (entries.size >= CACHE_SIZE) {
    const oldest = entries.keys().next();

    if (!oldest.done) entries.delete(oldest.value);
  }

  entries.set(id, now + (found ? 30_000 : 2_000));
  state.set(env.DIRECTORY, entries);

  return found;
}

function defaultMetering(env: Env): MeteringPolicy {
  const counting = env.BEACHBAR_USAGE !== "off";
  const configured = env.BEACHBAR_LIMITS;

  if (configured === undefined) return { kind: "default", counting, plan: null };

  let limits: SelfHostLimits;

  try {
    limits = SelfHostLimits.parse(JSON.parse(configured));
  } catch {
    throw new BoardError(
      "UNAVAILABLE",
      "invalid_limits",
      "BEACHBAR_LIMITS must be a JSON object with valid limits.",
    );
  }

  if (!counting && Object.values(limits).some((limit) => limit !== null)) {
    throw new BoardError(
      "UNAVAILABLE",
      "usage_required",
      "Configured limits require usage counting. Remove BEACHBAR_USAGE=off or the limits.",
    );
  }

  return { kind: "default", counting, plan: { ...limits, cycleAnchor: CALENDAR_MONTH_ANCHOR } };
}

export function tenantFor(env: Env, id: string): Tenant {
  const registry = () => env.REGISTRY.get(env.REGISTRY.idFromName(registryObjectName(id)));

  const isDefault = id === defaultTenant;

  return {
    id,
    get registry() {
      return registry();
    },
    board: (boardId) => env.BOARD.get(env.BOARD.idFromName(boardObjectName(id, boardId))),
    requireAdmin: async (request) => {
      // Hosted tenants have no admin key: the platform manages them over RPC.
      if (isDefault) return requireDefaultAdmin(request, env);

      throw new BoardError("UNAUTHORIZED", "admin_unauthorized", "The admin key is not valid.");
    },
    guard: () => guardFromEnv(env),
    tenantGuard: async () => {
      const stored = await registry().guardKey();

      if (stored.ok) {
        if (stored.data === null) return null;

        const key = await openGuardKey(stored.data, id, env.BEACHBAR_GUARD_ROOT_KEY);

        if (key !== null) return guardFromTenantKey(key);
      }

      return new PatternGuard("the tenant guard key is unavailable");
    },
    setGuardKey: async (key) => {
      const sealed = key === null ? null : await sealGuardKey(key, id, env.BEACHBAR_GUARD_ROOT_KEY);

      return await registry().setGuardKey(sealed);
    },
    metering: () => (isDefault ? defaultMetering(env) : { kind: "hosted" }),
  };
}

/** The tenant a request names, when it exists and is active. Hosted ids must pass `tenantId`. */
export async function resolveTenant(env: Env, id: string): Promise<Tenant | undefined> {
  if (id !== defaultTenant && !(hostedMode(env) && tenantId.safeParse(id).success)) return;

  if (id !== defaultTenant && !(await isActive(env, id))) return;

  return tenantFor(env, id);
}
