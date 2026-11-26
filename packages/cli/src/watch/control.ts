import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { type Server, createConnection, createServer } from "node:net";
import { join } from "node:path";

import { z } from "zod";

export const RexBlockId = z.string().regex(/^block:[A-Za-z0-9-]{1,64}$/);

const Navigation = z.object({ thread: z.number().int().positive().nullable() }).strict();
const TIMEOUT_MS = 300;
const MAX_REQUEST_BYTES = 64;

function directory(create: boolean): string | null {
  if (process.platform === "win32") return null;

  const uid = process.getuid?.();

  if (uid === undefined) return null;

  // Keep the name short enough for the Unix socket path limit, including on macOS.
  const path = join("/tmp", `beachbar-watch-${uid}`);

  try {
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });

    const stat = lstatSync(path);

    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o077) === 0 ? path : null;
  } catch {
    return null;
  }
}

function prefix(scope: string, blockId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([scope, blockId]))
    .digest("hex")
    .slice(0, 32);
}

export async function listenForNavigation(
  scope: string,
  blockId: string | undefined,
  navigate: (thread: number | null) => boolean,
): Promise<Server | null> {
  if (!RexBlockId.safeParse(blockId).success || blockId === undefined) return null;

  const path = directory(true);

  if (path === null) return null;

  const endpoint = join(path, `${prefix(scope, blockId)}-${randomBytes(6).toString("hex")}.sock`);

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let data = "";

    socket.setTimeout(TIMEOUT_MS, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;

      if (data.length > MAX_REQUEST_BYTES) socket.destroy();
    });
    socket.on("end", () => {
      try {
        const result = Navigation.safeParse(JSON.parse(data));

        socket.end(result.success && navigate(result.data.thread) ? "ok" : "no");
      } catch {
        socket.end("no");
      }
    });
  });

  return await new Promise((resolve) => {
    server.on("error", () => resolve(null));
    server.listen(endpoint, () => resolve(server));
  });
}

function send(endpoint: string, thread: number | null): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint, () => socket.end(JSON.stringify({ thread })));
    let reply = "";

    socket.setTimeout(TIMEOUT_MS, () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      reply += chunk;

      if (reply.length > 2) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", (failed) => resolve(!failed && reply === "ok"));
  });
}

export async function navigateWatch(
  scope: string,
  blocks: string[],
  thread: number | null,
): Promise<string | null> {
  const path = directory(false);

  if (path === null) return null;

  let names: string[];

  try {
    names = readdirSync(path);
  } catch {
    return null;
  }

  for (const block of blocks) {
    const start = `${prefix(scope, block)}-`;

    for (const name of names) {
      if (
        name.startsWith(start) &&
        name.endsWith(".sock") &&
        (await send(join(path, name), thread))
      )
        return block;
    }
  }

  return null;
}
