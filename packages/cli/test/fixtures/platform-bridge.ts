import { z } from "zod";

import type { Envelope } from "@beachside-internal/beachbar-protocol";

const RpcInput = z.record(z.string(), z.json());

type RpcInput = z.infer<typeof RpcInput>;

type RpcResult = z.infer<typeof Envelope>;

interface Env {
  TEST_REGISTRY: {
    getByName(name: string): { reserveBoard(id: string, name: string): Promise<RpcResult> };
  };
  BEACHBAR: { fetch(request: Request): Promise<Response> };
  CONTROL: {
    provision(input: RpcInput): Promise<RpcResult>;
    list(input: RpcInput): Promise<RpcResult>;
    inspect(input: RpcInput): Promise<RpcResult>;
    setPlan(input: RpcInput): Promise<RpcResult>;
    mintToken(input: RpcInput): Promise<RpcResult>;
  };
  OPERATOR: {
    setStatus(input: RpcInput): Promise<RpcResult>;
    rotateAdminKey(input: RpcInput): Promise<RpcResult>;
    erase(input: RpcInput): Promise<RpcResult>;
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname.startsWith("/__rpc/")) {
      const input = RpcInput.parse(await request.json());

      switch (url.pathname) {
        case "/__rpc/reserveBoard": {
          const { tenant, id, name } = z
            .object({
              tenant: z.string(),
              id: z.string(),
              name: z.string(),
            })
            .parse(input);

          return Response.json(await env.TEST_REGISTRY.getByName(tenant).reserveBoard(id, name));
        }

        case "/__rpc/provision":
          return Response.json(await env.CONTROL.provision(input));
        case "/__rpc/list":
          return Response.json(await env.CONTROL.list(input));
        case "/__rpc/inspect":
          return Response.json(await env.CONTROL.inspect(input));
        case "/__rpc/setPlan":
          return Response.json(await env.CONTROL.setPlan(input));
        case "/__rpc/mintToken":
          return Response.json(await env.CONTROL.mintToken(input));
        case "/__rpc/setStatus":
          return Response.json(await env.OPERATOR.setStatus(input));
        case "/__rpc/rotateAdminKey":
          return Response.json(await env.OPERATOR.rotateAdminKey(input));
        case "/__rpc/erase":
          return Response.json(await env.OPERATOR.erase(input));
      }
    }

    if (url.pathname.startsWith("/__host/")) {
      const [, , host, ...path] = url.pathname.split("/");
      url.hostname = host;
      url.port = "";
      url.pathname = "/" + path.join("/");

      return await env.BEACHBAR.fetch(new Request(url, request));
    }

    return await env.BEACHBAR.fetch(request);
  },
};
