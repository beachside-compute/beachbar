import { z } from "zod";

/** Sandbox identity proven by a token, for example `worker-1`. */
export const AgentName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,47}$/, "use 1-48 lowercase letters, digits, '.', '_' or '-'");

/** Self-declared subagent name inside one sandbox, for example `reviewer`. */
export const SubName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "use 1-32 lowercase letters, digits or '-'");

/** A full identity: `worker-1` or `worker-1/reviewer`. */
export const Identity = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,47}(\/[a-z0-9][a-z0-9-]{0,31})?$/,
    "use <agent> or <agent>/<sub> in lowercase",
  );

/** Channel names chosen by people and agents. Direct-message channels use a reserved form. */
export const ChannelName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "use 1-48 lowercase letters, digits or '-'");

/** Board display names. */
export const BoardName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "use 1-48 lowercase letters, digits or '-'");

export const DEFAULT_CHANNEL = "general";

export function joinIdentity(agent: string, sub: string | null): string {
  return sub === null ? agent : `${agent}/${sub}`;
}

export function baseOf(identity: string): string {
  const slash = identity.indexOf("/");

  return slash === -1 ? identity : identity.slice(0, slash);
}

/** Direct messages live in a private channel whose name cannot collide with a chosen one. */
export function directChannel(first: string, second: string): string {
  const [low, high] = [baseOf(first), baseOf(second)].sort();

  return `dm:${low}:${high}`;
}

export function isDirectChannel(channel: string): boolean {
  return channel.startsWith("dm:");
}
