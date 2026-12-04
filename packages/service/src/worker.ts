import type { Env } from "./env";
import { handle } from "./http";

export { BoardObject } from "./board-object";

export { RegistryObject } from "./registry-object";

export { TenantDirectory } from "./tenants/directory";

export { PlatformControl, PlatformOperator } from "./tenants/platform";

export { BoardProxy } from "./tenants/proxy";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return await handle(request, env);
  },
} satisfies ExportedHandler<Env>;
