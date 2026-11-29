import { BoardError, isHostedPersonName } from "@beachside-internal/beachbar-protocol";

export function requireOrdinaryAgent(agent: string, hosted: boolean): void {
  if (hosted && isHostedPersonName(agent)) {
    throw new BoardError(
      "INVALID",
      "reserved_agent_name",
      "This agent name is reserved for hosted person sessions.",
    );
  }
}
