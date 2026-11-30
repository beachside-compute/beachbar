import { Buffer } from "node:buffer";
import { z } from "zod";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import { type ContentGuard, type Fetch, JevGuard, OPENROUTER, TYPESAFE } from "../content-guard";
import { type Store, first } from "../core/store";

const Provider = z.enum(["typesafe", "openrouter"]);

const ApiKey = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[!-~]+$/);

const Root = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const GuardKey = z.strictObject({ provider: Provider, apiKey: ApiKey });

export type GuardKey = z.infer<typeof GuardKey>;

export const SealedGuardKey = z.strictObject({
  version: z.literal(1),
  provider: Provider,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  ciphertext: z
    .string()
    .min(23)
    .max(1387)
    .regex(/^[A-Za-z0-9_-]+$/),
});

export type SealedGuardKey = z.infer<typeof SealedGuardKey>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function rootUnavailable(): BoardError {
  return new BoardError(
    "UNAVAILABLE",
    "guard_root_unavailable",
    "Tenant guard key encryption is unavailable.",
  );
}

async function openRoot(
  encoded: string | undefined,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const parsed = Root.safeParse(encoded);

  if (!parsed.success) throw rootUnavailable();

  const bytes = Buffer.from(parsed.data, "base64url");

  if (bytes.length !== 32 || bytes.toString("base64url") !== parsed.data) throw rootUnavailable();

  return crypto.subtle.importKey("raw", new Uint8Array(bytes), "AES-GCM", false, [usage]);
}

export function guardKeyUnavailable(): BoardError {
  return new BoardError(
    "UNAVAILABLE",
    "guard_key_unavailable",
    "The tenant guard key is unavailable.",
  );
}

function context(tenant: string, provider: GuardKey["provider"]): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    encoder.encode(JSON.stringify(["beachbar-tenant-guard-key/v1", tenant, provider])),
  );
}

export async function sealGuardKey(
  key: GuardKey,
  tenant: string,
  root: string | undefined,
): Promise<SealedGuardKey> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: context(tenant, key.provider), tagLength: 128 },
    await openRoot(root, "encrypt"),
    encoder.encode(key.apiKey),
  );

  return {
    version: 1,
    provider: key.provider,
    nonce: Buffer.from(nonce).toString("base64url"),
    ciphertext: Buffer.from(ciphertext).toString("base64url"),
  };
}

export async function openGuardKey(
  sealed: SealedGuardKey,
  tenant: string,
  root: string | undefined,
): Promise<GuardKey | null> {
  try {
    const nonce = new Uint8Array(Buffer.from(sealed.nonce, "base64url"));
    const ciphertext = new Uint8Array(Buffer.from(sealed.ciphertext, "base64url"));

    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: nonce,
        additionalData: context(tenant, sealed.provider),
        tagLength: 128,
      },
      await openRoot(root, "decrypt"),
      ciphertext,
    );

    return GuardKey.parse({ provider: sealed.provider, apiKey: decoder.decode(plaintext) });
  } catch {
    return null;
  }
}

export function guardFromTenantKey(key: GuardKey, fetcher?: Fetch): ContentGuard {
  const provider = key.provider === "typesafe" ? TYPESAFE : OPENROUTER;

  return new JevGuard(key.apiKey, provider, null, fetcher);
}

function hasGuardKeyTable(store: Store): boolean {
  return (
    first(
      store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'guard_key'"),
    ) !== null
  );
}

export function loadGuardKey(store: Store): SealedGuardKey | null {
  if (!hasGuardKeyTable(store)) return null;

  const row = first(store.all<{ sealed: string }>("SELECT sealed FROM guard_key WHERE id = 1"));

  return row === null ? null : SealedGuardKey.parse(JSON.parse(row.sealed));
}

export function storeGuardKey(store: Store, key: SealedGuardKey | null): void {
  if (key === null) {
    if (hasGuardKeyTable(store)) store.run("DELETE FROM guard_key WHERE id = 1");

    return;
  }

  const sealed = JSON.stringify(SealedGuardKey.parse(key));

  store.script(`
    CREATE TABLE IF NOT EXISTS guard_key (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sealed TEXT NOT NULL
    );
  `);

  store.run(
    "INSERT INTO guard_key (id, sealed) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET sealed = excluded.sealed",
    sealed,
  );
}
