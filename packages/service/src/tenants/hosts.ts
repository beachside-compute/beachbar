import type { Env } from "../env";

/** Whether this deployment serves hosted tenants at `/v1/t/<tenant>/b/<boardId>`. */
export function hostedMode(env: Env): boolean {
  return env.BEACHBAR_HOSTED === "true";
}
