import { z } from "zod";

import type { Env } from "../env";
import { defaultTenant, tenantId } from "./identity";

const hostname = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);

const tenantDomain = hostname.max(220);

const hostAliases = z
  .array(z.union([hostname, z.ipv4(), z.literal("localhost"), z.literal("[::1]")]))
  .max(32);

function normalizedHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

export function tenantHosts(env: Env): { domain: string; aliases: string[] } | undefined {
  if (env.BEACHBAR_TENANT_DOMAIN === undefined) return;

  const domain = tenantDomain.safeParse(env.BEACHBAR_TENANT_DOMAIN);

  const aliases = hostAliases.safeParse(
    (env.BEACHBAR_HOST_ALIASES ?? "")
      .split(",")
      .map((alias) => normalizedHost(alias.trim()))
      .filter(Boolean),
  );

  if (!domain.success || !aliases.success)
    throw new Error("Invalid Beachbar hostname configuration");

  if (aliases.data.some((alias) => alias.endsWith(`.${domain.data}`))) {
    throw new Error("Invalid Beachbar hostname configuration");
  }

  return { domain: domain.data, aliases: aliases.data };
}

export function requestTenant(env: Env, url: URL): string | undefined {
  const config = tenantHosts(env);

  if (config === undefined) return defaultTenant;

  const suffix = `.${config.domain}`;
  const host = normalizedHost(url.hostname);

  if (host === config.domain || config.aliases.includes(host)) return defaultTenant;

  if (!host.endsWith(suffix)) return;

  return tenantId.safeParse(host.slice(0, -suffix.length)).data;
}
