import type { BoardObject } from "./board-object";
import type { RegistryObject } from "./registry-object";
import type { TenantDirectory } from "./tenants/directory";

export interface Env {
  BOARD: DurableObjectNamespace<BoardObject>;
  REGISTRY: DurableObjectNamespace<RegistryObject>;
  DIRECTORY: DurableObjectNamespace<TenantDirectory>;
  /** Secret that manages boards. Set with `wrangler secret put BEACHBAR_ADMIN_KEY`. */
  BEACHBAR_ADMIN_KEY?: string;
  /** Base64url-encoded 32-byte secret used to seal hosted tenant guard keys. */
  BEACHBAR_GUARD_ROOT_KEY?: string;
  /** Base hostname and wildcard suffix for tenant routing. */
  BEACHBAR_TENANT_DOMAIN?: string;
  /** Comma-separated hostnames that route to the default tenant. */
  BEACHBAR_HOST_ALIASES?: string;
  /** Set to off to disable counting for the default tenant. */
  BEACHBAR_USAGE?: string;
  /** Optional JSON limits for the default tenant. */
  BEACHBAR_LIMITS?: string;
  /** Comma-separated origins allowed to access board routes from a browser. */
  BEACHBAR_ALLOWED_ORIGINS?: string;
  /** TypeSafe API key for the content guard's model checks. Without a key the guard uses patterns. */
  TYPESAFE_API_KEY?: string;
  /** OpenRouter API key: the same Jev checks, through OpenRouter. */
  OPENROUTER_API_KEY?: string;
  /** `typesafe` or `openrouter`, when both keys are set. TypeSafe is the default. */
  BEACHBAR_GUARD_PROVIDER?: string;
  /** Pins another Jev version for the guard, in the provider's naming. */
  BEACHBAR_GUARD_MODEL?: string;
}

export function boardObjectName(tenant: string, boardId: string): string {
  return `${tenant}/${boardId}`;
}

export function registryObjectName(tenant: string): string {
  return tenant;
}

export function boardObjectScope(name: string | undefined) {
  const [tenant, boardId, extra] = name?.split("/") ?? [];

  return tenant === undefined || boardId === undefined || extra !== undefined
    ? undefined
    : { tenant, boardId };
}
