import { z } from "zod";

import type { Envelope } from "@beachside-internal/beachbar-protocol";

const RpcInput = z.record(z.string(), z.json());

type RpcInput = z.infer<typeof RpcInput>;

type RpcResult = z.infer<typeof Envelope>;

type Entrypoint = Record<string, ((input: RpcInput) => Promise<RpcResult>) | undefined>;

interface Env {
  TEST_REGISTRY: {
    getByName(name: string): { reserveBoard(id: string, name: string): Promise<RpcResult> };
  };
  BEACHBAR: { fetch(request: Request): Promise<Response> };
  CONTROL: Entrypoint;
  OPERATOR: Entrypoint;
  PROXY: Entrypoint & { fetch(request: Request): Promise<Response> };
}

/** Stands in for the hosting platform: it calls the private entrypoints over service bindings. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const [, scope, method] = url.pathname.split("/");

    if (scope === "__proxy" && method === "ws") {
      // The platform strips anything the client sent and sets the verified actor itself.
      const headers = new Headers();

      request.headers.forEach((value, name) => {
        if (!name.startsWith("x-beachbar-")) headers.set(name, value);
      });

      headers.set("x-beachbar-proxy-tenant", url.searchParams.get("tenant") ?? "");
      headers.set("x-beachbar-proxy-board", url.searchParams.get("board") ?? "");
      headers.set("x-beachbar-proxy-actor", url.searchParams.get("actor") ?? "");

      for (const name of ["tenant", "board", "actor"]) url.searchParams.delete(name);

      return await env.PROXY.fetch(new Request(url, { headers }));
    }

    if (request.method === "POST" && scope?.startsWith("__") && method !== undefined) {
      const input = RpcInput.parse(await request.json());

      if (scope === "__registry" && method === "reserveBoard") {
        const { tenant, id, name } = z
          .object({ tenant: z.string(), id: z.string(), name: z.string() })
          .parse(input);

        return Response.json(await env.TEST_REGISTRY.getByName(tenant).reserveBoard(id, name));
      }

      const entrypoint =
        scope === "__rpc"
          ? env.CONTROL
          : scope === "__operator"
            ? env.OPERATOR
            : scope === "__proxy"
              ? env.PROXY
              : undefined;

      const call = entrypoint?.[method];

      if (call !== undefined) return Response.json(await call(input));
    }

    return await env.BEACHBAR.fetch(request);
  },
};
