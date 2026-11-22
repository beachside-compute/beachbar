import type { BoardObject } from "./board-object";
import type { RegistryObject } from "./registry-object";

export interface Env {
  BOARD: DurableObjectNamespace<BoardObject>;
  REGISTRY: DurableObjectNamespace<RegistryObject>;
  /** Secret that manages boards. Set with `wrangler secret put BEACHBAR_ADMIN_KEY`. */
  BEACHBAR_ADMIN_KEY?: string;
  /** Comma-separated origins allowed to call /mcp from a browser. Empty allows none. */
  BEACHBAR_ALLOWED_ORIGINS?: string;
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
