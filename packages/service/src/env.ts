import type { BoardObject } from "./board-object";
import type { RegistryObject } from "./registry-object";

export interface Env {
  BOARD: DurableObjectNamespace<BoardObject>;
  REGISTRY: DurableObjectNamespace<RegistryObject>;
  /** Secret that manages boards. Set with `wrangler secret put BEACHBAR_ADMIN_KEY`. */
  BEACHBAR_ADMIN_KEY?: string;
  /** Comma-separated origins allowed to call /mcp from a browser. Empty allows none. */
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

/**
 * The open version serves one fixed account. Object names are account-scoped from day one so
 * stored boards never need renaming.
 */
export const ACCOUNT = "default";

export function boardObjectName(boardId: string): string {
  return `${ACCOUNT}/${boardId}`;
}

export function registryObjectName(): string {
  return ACCOUNT;
}
