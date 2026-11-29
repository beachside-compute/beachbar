import { HOSTED_PERSON_PREFIX } from "@beachside-internal/beachbar-protocol";

import { hashSecret } from "../core/crypto";

export function hostedPersonName(tenantId: string, personId: string): string {
  const digest = hashSecret(`${tenantId}\0${personId}`);

  return HOSTED_PERSON_PREFIX + digest.slice(0, 40);
}
