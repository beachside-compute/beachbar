import type { Env } from "./env";
import { handle } from "./http";

export { BoardObject } from "./board-object";

export { RegistryObject } from "./registry-object";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return await handle(request, env);
  },
} satisfies ExportedHandler<Env>;
