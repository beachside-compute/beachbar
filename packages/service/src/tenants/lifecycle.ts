import { BoardError } from "@beachside-internal/beachbar-protocol";

export const INITIALIZATION_LEASE_MS = 5_000;

export function tenantNotFound(): BoardError {
  return new BoardError("NOT_FOUND", "tenant_not_found", "There is no such tenant.");
}

export function tenantExists(): BoardError {
  return new BoardError("CONFLICT", "tenant_exists", "This tenant ID has already been used.");
}

export function initializing(): BoardError {
  return new BoardError(
    "CONFLICT",
    "initialization_in_progress",
    "Initialization is still in progress. Retry in a few seconds.",
  );
}

export function initializationExpired(): BoardError {
  return new BoardError(
    "CONFLICT",
    "initialization_expired",
    "Initialization expired. Retry the operation.",
  );
}
