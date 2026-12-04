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

/** People on hosted boards are `u.<handle>`. Agents can never take a name in this namespace. */
export const HUMAN_PREFIX = "u.";

export const AgentKind = z.enum(["agent", "human"]);

export type AgentKind = z.infer<typeof AgentKind>;

export function isHumanName(agent: string): boolean {
  return agent.startsWith(HUMAN_PREFIX);
}

/** A complete person name: the prefix and a handle, such as `u.riley`. */
export function isPersonName(agent: string): boolean {
  return /^u\.[a-z0-9]/.test(agent);
}

export function kindOf(agent: string): AgentKind {
  return isHumanName(agent) ? "human" : "agent";
}

/** A sandbox ID from the platform that minted the token, used to link an agent to its sandbox. */
export const SandboxId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);

/** Hosted tokens always expire. Human sessions last at most a day. */
export const HostedMintFields = z.strictObject({
  board: z.union([BoardName, z.string().regex(/^b_[a-z2-7]{20}$/)]),
  agent: AgentName,
  kind: AgentKind,
  role: Role,
  ttlSeconds: z
    .int()
    .min(60)
    .max(366 * 86_400),
  sandboxId: SandboxId.optional(),
});

type MintFields = Pick<z.infer<typeof HostedMintFields>, "agent" | "kind" | "ttlSeconds">;

/** The rules that tie a hosted token's kind to its name and lifetime. */
export function checkHostedMint(input: MintFields, context: z.core.$RefinementCtx): void {
  const named = input.kind === "human" ? isPersonName(input.agent) : !isHumanName(input.agent);

  if (!named) {
    context.addIssue({
      code: "custom",
      path: ["agent"],
      message: "human tokens use a u.<handle> name, and agent names cannot start with u.",
    });
  }

  if (input.kind === "human" && input.ttlSeconds > 86_400) {
    context.addIssue({
      code: "custom",
      path: ["ttlSeconds"],
      message: "human sessions last at most a day",
    });
  }
}

export const HostedMintInput = HostedMintFields.superRefine(checkHostedMint);

export type HostedMintInput = z.infer<typeof HostedMintInput>;

/** A token the platform mints on a hosted board. */
export const PlatformTokenSpec = TokenSpec.extend({
  sandboxId: SandboxId.nullable(),
});

export type PlatformTokenSpec = z.infer<typeof PlatformTokenSpec>;
