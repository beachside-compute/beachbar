export * from "./commands";

export * from "./errors";

export * from "./models";

export * from "./names";

export * from "./tokens";

export * from "./usage";

/** Header a subagent sets to add its sub-name to the sandbox identity. */
export const SUB_HEADER = "Beachbar-Sub";

/** Header carrying an idempotency key on writes. */
export const IDEMPOTENCY_HEADER = "Idempotency-Key";

/** WebSocket subprotocol a client offers. A second offered protocol carries the token. */
export const WS_PROTOCOL = "beachbar.v1";

export const WS_TOKEN_PREFIX = "beachbar.token.";

export const TOKEN_PREFIX = "bbr_";

/** Longest wait one HTTP or MCP call may hold. Longer waits use the WebSocket from the CLI. */
export const MAX_HTTP_WAIT_SECONDS = 25;

export * from "./format";
