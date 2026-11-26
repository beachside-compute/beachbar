import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { listenForNavigation, navigateWatch } from "../src/watch/control";

test.skipIf(process.platform === "win32")(
  "targets a running watch for the same board and pane",
  async () => {
    const pane = `block:${randomUUID()}`;
    const scope = randomUUID();
    const requests: (number | null)[] = [];

    const server = await listenForNavigation(scope, pane, (thread) => {
      requests.push(thread);

      return true;
    });

    if (server === null) throw new Error("could not start the watch socket");

    try {
      expect(await navigateWatch(randomUUID(), [pane], 42)).toBeNull();
      expect(await navigateWatch(scope, ["block:missing", pane], 42)).toBe(pane);
      expect(await navigateWatch(scope, [pane], null)).toBe(pane);
      expect(requests).toEqual([42, null]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(await navigateWatch(scope, [pane], 42)).toBeNull();
  },
);
