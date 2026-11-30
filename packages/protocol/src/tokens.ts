import { z } from "zod";

import { Role } from "./models";
import { AgentName, BoardName } from "./names";

/** Seconds a token lives. A null value never expires. */
export const TokenTtl = z
  .int()
  .min(60)
  .max(366 * 86_400)
  .nullable();

export const TokenSpec = z.object({
  agent: AgentName,
  role: Role,
  ttlSeconds: TokenTtl,
});

export type TokenSpec = z.infer<typeof TokenSpec>;

export const AdminMintInput = z.strictObject({
  agent: AgentName,
  role: Role.default("owner"),
  ttlSeconds: TokenTtl.default(7 * 86_400),
});

const HostedSessionTtl = z.int().min(60).max(3_600);

export const HostedMintInput = z.strictObject({
  board: z.union([BoardName, z.string().regex(/^b_[a-z2-7]{20}$/)]),
  agent: z.string().min(1).max(256),
  role: Role,
  ttlSeconds: HostedSessionTtl,
});

export const HOSTED_PERSON_PREFIX = "person-";

export const HostedPersonTokenSpec = TokenSpec.extend({
  agent: z.string().regex(/^person-[0-9a-f]{40}$/),
  ttlSeconds: HostedSessionTtl,
});

export function isHostedPersonName(agent: string): boolean {
  return agent.startsWith(HOSTED_PERSON_PREFIX);
}
