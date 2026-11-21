import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { TOKEN_PREFIX } from "@beachside-internal/beachbar-protocol";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Lowercase base32 identifier with `bits` of randomness, for board and token IDs. */
export function randomId(prefix: string, length: number): string {
  const bytes = randomBytes(length);
  let id = prefix;

  for (const byte of bytes) id += BASE32[byte % 32];

  return id;
}

export function newToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** Constant-time comparison of two secrets of any length. */
export function secretsEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();

  return timingSafeEqual(leftHash, rightHash);
}
