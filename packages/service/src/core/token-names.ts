import { BoardError, isHumanName } from "@beachside-internal/beachbar-protocol";

/** Agent names never use the `u.` namespace, so an agent can never pose as a person. */
export function requireOrdinaryAgent(agent: string): void {
  if (isHumanName(agent)) {
    throw new BoardError(
      "INVALID",
      "reserved_agent_name",
      "Names starting with u. are reserved for people.",
    );
  }
}
