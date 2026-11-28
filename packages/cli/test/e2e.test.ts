import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import * as tui from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";

import type { BoardEvent } from "@beachside-internal/beachbar-protocol";

import type { BoardClient } from "../src/client";
import type { Environment } from "../src/config";
import { boardFromEnv, openSavedBoard } from "../src/lib";
import { run } from "../src/run";
import { mount } from "../src/watch/app";
import { loadTheme } from "../src/watch/theme";
import { WatchController } from "../src/watch/controller";
import { sidebarRows } from "../src/watch/model";
import { ADMIN_KEY, type LocalWorker, startLocalWorker } from "./local-worker";

interface Captured {
  code: number;
  out: string;
  err: string;
}

let worker: LocalWorker;

const ownerEnv = {
  BEACHBAR_CONFIG: join(mkdtempSync(join(tmpdir(), "beachbar-cli-")), "config.json"),
};

async function cli(argv: string[], env: Environment, stdin = ""): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];

  const code = await run(argv, env, {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    stdin: async () => stdin,
  });

  return { code, out: out.join("\n"), err: err.join("\n") };
}

function liveEvents(client: BoardClient, marker: string, taskRefusals: boolean) {
  const events: BoardEvent[] = [];

  const subscription = client.subscription({
    mode: "all",
    thread: null,
    once: false,
    peek: true,
    timeoutMs: 10_000,
    taskRefusals,
  });

  let ready: () => void = () => {};

  const connected = new Promise<void>((resolve) => {
    ready = resolve;
  });

  const finished = subscription.run(10_000, (frame) => {
    ready();

    if (frame.type !== "events") return false;

    events.push(...frame.events);

    return frame.events.some((event) => event.message?.body === marker);
  });

  return {
    connected: Promise.race([
      connected,
      finished.then(() => {
        throw new Error("The live subscription closed before it was ready.");
      }),
    ]),
    finished,
    events,
    close: () => subscription.close(),
  };
}

const Minted = z.object({ data: z.object({ url: z.string(), token: z.string() }) });

type AgentEnv = {
  BEACHBAR_URL: string;
  BEACHBAR_TOKEN: string;
  BEACHBAR_CONFIG: string;
};

let agentEnv: AgentEnv;

beforeAll(async () => {
  worker = await startLocalWorker();
}, 90_000);

afterAll(async () => {
  await worker.stop();
});

describe("beachbar against a local Worker", () => {
  test("an owner sets up a board and a worker takes, discusses and finishes a task", async () => {
    const login = await cli(
      ["login", "--url", worker.origin, "--admin-key", "-"],
      ownerEnv,
      ADMIN_KEY,
    );

    expect(login.code).toBe(0);
    expect((await cli(["board", "create", "fix-auth"], ownerEnv)).code).toBe(0);
    expect(
      (await cli(["task", "add", "Add a rate limiter. Done when tests pass."], ownerEnv)).code,
    ).toBe(0);

    const minted = Minted.parse(
      JSON.parse((await cli(["--json", "token", "mint", "worker-1"], ownerEnv)).out),
    );

    agentEnv = {
      BEACHBAR_URL: minted.data.url,
      BEACHBAR_TOKEN: minted.data.token,
      BEACHBAR_CONFIG: "/nonexistent/beachbar.json",
    };

    const status = await cli(["status"], agentEnv);

    expect(status.out).toContain("you are worker-1 (worker)");

    const actions = await cli(["task", "actions"], agentEnv);
    const actionsJson = await cli(["--json", "task", "actions"], agentEnv);

    expect(actions.code).toBe(0);
    expect(actions.out).toContain("actions: reply, take");
    expect(JSON.parse(actionsJson.out)).toMatchObject({
      data: { tasks: [{ id: 1, actions: ["reply", "take"] }], canReopen: false },
    });

    const taken = await cli(["task", "take", "--next"], agentEnv);

    expect(taken.out).toContain("took #1 taken · worker-1");

    const waiting = cli(["wait", "--timeout", "20s"], agentEnv);

    await Bun.sleep(1_000);
    await cli(["reply", "#1", "@worker-1 use 100 requests a minute"], ownerEnv);

    const woken = await waiting;

    expect(woken.code).toBe(0);
    expect(woken.out).toContain("use 100 requests a minute");

    const done = await cli(["task", "done", "1", "branch fix-limiter; bun test passes"], agentEnv);

    expect(done.out).toContain("done #1 done");

    const again = await cli(["task", "take", "--next"], agentEnv);

    expect(again.code).toBe(3);
    expect(again.err).toContain("nothing_open");
  }, 60_000);

  test("take --next --wait wakes when a task is added", async () => {
    const taking = cli(["task", "take", "--next", "--wait", "20s"], agentEnv);

    await Bun.sleep(1_500);
    await cli(["task", "add", "Write the docs."], ownerEnv);

    const taken = await taking;

    expect(taken.code).toBe(0);
    expect(taken.out).toContain("Write the docs.");
  }, 30_000);

  test("a worker cannot read a private channel it is not in", async () => {
    await cli(["channel", "create", "owners", "--private"], ownerEnv);
    await cli(["post", "owners", "budget notes"], ownerEnv);

    const read = await cli(["read", "owners"], agentEnv);

    expect(read.code).toBe(3);

    const owner = openSavedBoard(ownerEnv).client;
    const ownerHistory = await owner.agentMessages("owner", null, 50);
    const workerHistory = await boardFromEnv(agentEnv)?.agentMessages("owner", null, 50);

    expect(ownerHistory.map((entry) => entry.body)).toContain("budget notes");
    expect(workerHistory?.map((entry) => entry.body)).not.toContain("budget notes");
  }, 30_000);

  test("agent history validates the author and paginates with decimal IDs", async () => {
    const request = (query: string) =>
      fetch(`${agentEnv.BEACHBAR_URL}/agent-messages?${query}`, {
        headers: { Authorization: `Bearer ${agentEnv.BEACHBAR_TOKEN}` },
      });

    const page = await request("author=owner&limit=1");
    const body = z.object({ data: z.array(z.object({ id: z.number() })) });

    expect(page.status).toBe(200);

    const {
      data: [last],
    } = body.parse(await page.json());

    expect(last?.id).toBeGreaterThan(1);

    const older = await request(`author=owner&limit=1&before=${last?.id}`);

    expect(older.status).toBe(200);
    expect(body.parse(await older.json()).data[0]?.id).toBeLessThan(last?.id ?? 0);

    const missing = await request("limit=1");
    const invalid = await request("author=owner&before=1e3");

    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { message: "author is required" } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      error: { message: "before must be a positive integer" },
    });
  }, 30_000);

  test("the remote MCP endpoint works with the official client", async () => {
    const client = new Client({ name: "beachbar-e2e", version: "1.0.0" });

    const transport = new StreamableHTTPClientTransport(new URL(`${agentEnv.BEACHBAR_URL}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${agentEnv.BEACHBAR_TOKEN}` } },
    });

    await client.connect(transport);

    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toContain("task_take");

    const status = z
      .object({ content: z.array(z.object({ type: z.string(), text: z.string() })) })
      .parse(await client.callTool({ name: "board_status", arguments: { sub: "helper" } }));

    expect(status.content[0].text).toContain("worker-1/helper");
    await client.close();
  }, 30_000);

  test("the content guard blocks a credential and logs it to the owner", async () => {
    const enforce = await cli(["board", "guard", "enforce", "--checks", "secret"], ownerEnv);

    expect(enforce.code).toBe(0);
    expect(enforce.out).toContain("content guard: enforce · checks secret");

    await cli(["inbox"], ownerEnv);

    const leaked = await cli(
      ["post", `deploy key ${["AKIA", "IOSFODNN7", "EXAMPLE"].join("")}`],
      agentEnv,
    );

    expect(leaked.code).not.toBe(0);
    expect(leaked.err).toContain("content guard blocked");

    const fine = await cli(["post", "set the key in the sandbox env"], agentEnv);

    expect(fine.code).toBe(0);

    // Without TYPESAFE_API_KEY the injection check cannot run: report mode keeps and logs.
    await cli(["board", "guard", "report", "--checks", "secret,injection"], ownerEnv);

    expect((await cli(["post", "status: tests green"], agentEnv)).code).toBe(0);

    const inbox = await cli(["inbox"], ownerEnv);

    expect(inbox.out).toContain("guard blocked a post by worker-1 (secret 1.00)");
    expect(inbox.out).toContain("guard could not check");
    expect(inbox.out).not.toContain("AKIA");

    expect((await cli(["board", "guard", "off"], ownerEnv)).out).toStartWith("content guard: off");
  });

  test("watch --once prints the agent's view of the board", async () => {
    const frame = await cli(["watch", "--once"], agentEnv);

    expect(frame.code).toBe(0);
    expect(frame.out).toContain("fix-auth · worker-1");
    expect(frame.out).toContain("Tasks");
    expect(frame.out).toContain("↑↓ ⏎ open");
    expect(
      frame.out.split("\n").every((entry) => entry.startsWith("next:") || entry.length <= 40),
    ).toBe(true);

    const json = await cli(["watch", "--once", "--json"], agentEnv);

    expect(json.out).toContain('"width":40');
  });

  test("the owner's Watch composer posts a multiline reply", async () => {
    const owner = openSavedBoard(ownerEnv).client;
    const status = await owner.status();

    const { message } = await owner.post({
      channel: "general",
      replyTo: null,
      kind: "note",
      body: "Watch composer integration",
    });

    const controller = new WatchController(owner, { writer: owner });

    try {
      await controller.load();
      controller.resize(46);
      controller.openThread(message.id);
      await controller.opened();
      await controller.key("r");
      expect(controller.state.action).toMatchObject({
        kind: "input",
        form: { action: "reply", id: message.id },
      });
      await controller.submit("First line from Watch.\nSecond line.");

      const reply = z
        .object({
          data: z.object({
            replies: z.array(z.object({ author: z.string(), role: z.string(), body: z.string() })),
          }),
        })
        .parse(JSON.parse((await cli(["--json", "read", `#${message.id}`], ownerEnv)).out));

      expect(reply.data.replies).toContainEqual({
        author: status.me.name,
        role: "owner",
        body: "First line from Watch.\nSecond line.",
      });
    } finally {
      controller.stop();
    }
  }, 30_000);

  test("the Watch can start a new direct message in the owner's conversation", async () => {
    const owner = openSavedBoard(ownerEnv).client;
    const { message } = await owner.dm("worker-1", "Opening a DM from the CLI.");
    const controller = new WatchController(owner, { writer: owner });

    try {
      await controller.load();
      controller.resize(46);
      await controller.key("c");

      const index = sidebarRows(controller.state)
        .filter((entry) => entry.kind === "channel" || entry.kind === "direct")
        .findIndex((entry) => "channel" in entry && entry.channel.name === message.channel);

      expect(index).toBeGreaterThanOrEqual(0);

      for (let row = 0; row < index; row += 1) await controller.key("down");

      await controller.key("return");
      expect(controller.state.channel?.name).toBe(message.channel);
      await controller.key("n");
      expect(controller.state.action).toMatchObject({
        kind: "input",
        form: { action: "dm", channel: message.channel, recipient: "worker-1" },
      });
      expect(await controller.key("tab")).toBe("none");
      await controller.submit("Starting a separate DM in Watch.");
      const roots = await boardFromEnv(agentEnv)?.threads(message.channel, 50);

      expect(roots?.map(({ root }) => root.body)).toContain("Starting a separate DM in Watch.");
    } finally {
      controller.stop();
    }
  }, 30_000);

  test("live guard and refused-take events respect viewer roles and stream opt-in", async () => {
    const owner = openSavedBoard(ownerEnv).client;
    const agent = boardFromEnv(agentEnv);

    if (agent === null) throw new Error("Expected the test worker token.");

    const { message } = await owner.addTask(
      "general",
      "Keep this task held for the live test.",
      null,
    );

    const taskId = message.id;

    await owner.take(taskId, null);
    expect((await cli(["board", "guard", "enforce", "--checks", "secret"], ownerEnv)).code).toBe(0);

    const marker = "End of the Watch activity privacy test.";
    const current = liveEvents(owner, marker, true);
    const legacy = liveEvents(owner, marker, false);
    const workerEvents = liveEvents(agent, marker, true);
    const streams = [current, legacy, workerEvents];

    try {
      await Promise.all(streams.map((stream) => stream.connected));
      await expect(agent.take(taskId, null)).rejects.toMatchObject({ reason: "task_taken" });
      await expect(
        agent.post({
          channel: "general",
          replyTo: null,
          kind: "note",
          body: `deploy key ${["AKIA", "IOSFODNN7", "EXAMPLE"].join("")}`,
        }),
      ).rejects.toMatchObject({ reason: "guard_blocked" });
      await owner.post({ channel: "general", replyTo: null, kind: "note", body: marker });

      expect(await Promise.all(streams.map((stream) => stream.finished))).toEqual([
        true,
        true,
        true,
      ]);
      expect(current.events).toContainEqual(
        expect.objectContaining({
          type: "task.take_refused",
          channel: "general",
          actor: "worker-1",
          task: expect.objectContaining({ id: taskId }),
        }),
      );
      expect(current.events).toContainEqual(
        expect.objectContaining({
          type: "guard.blocked",
          channel: "general",
          actor: "worker-1",
          message: null,
          task: null,
        }),
      );
      expect(legacy.events.map((event) => event.type)).not.toContain("task.take_refused");
      expect(legacy.events.map((event) => event.type)).toContain("guard.blocked");
      expect(workerEvents.events.map((event) => event.type)).not.toContain("task.take_refused");
      expect(workerEvents.events.map((event) => event.type)).not.toContain("guard.blocked");
      expect((await owner.thread(taskId)).task?.holder).toBe((await owner.status()).me.name);
    } finally {
      for (const stream of streams) stream.close();

      await cli(["board", "guard", "off"], ownerEnv);
    }
  }, 30_000);

  test("Watch filters completed tasks, creates channels, and messages an agent", async () => {
    const fixtureEnv = {
      BEACHBAR_CONFIG: join(mkdtempSync(join(tmpdir(), "beachbar-watch-")), "config.json"),
    };

    expect(
      (await cli(["login", "--url", worker.origin, "--admin-key", "-"], fixtureEnv, ADMIN_KEY))
        .code,
    ).toBe(0);
    expect((await cli(["board", "create", "watch-check"], fixtureEnv)).code).toBe(0);

    const minted = Minted.parse(
      JSON.parse((await cli(["--json", "token", "mint", "worker-1"], fixtureEnv)).out),
    );

    const owner = openSavedBoard(fixtureEnv).client;

    const agent = boardFromEnv({
      BEACHBAR_URL: minted.data.url,
      BEACHBAR_TOKEN: minted.data.token,
    });

    if (agent === null) throw new Error("Expected the test worker token.");

    await agent.status();

    const brief = "Completed Watch fixture";
    const { message: completed } = await owner.addTask("general", brief, null);
    await owner.take(completed.id, null);
    await owner.done(completed.id, "Verified by the Watch integration test");

    const controller = new WatchController(owner, { writer: owner });
    await using screen = await createTestRenderer({ width: 46, height: 36 });

    try {
      await controller.load();
      mount(tui, screen.renderer, controller, loadTheme("ocean", {}), null, () => {});
      await controller.key("T");
      screen.mockInput.pressKey("f");
      await screen.waitForFrame((frame) => frame.includes(brief));
      expect(controller.state.taskFilter).toBe("done");

      await controller.key("C");
      await controller.submit("watch-review");
      expect(controller.state.channel?.name).toBe("watch-review");
      expect(await owner.channels()).toContainEqual(
        expect.objectContaining({ name: "watch-review" }),
      );
      await controller.key("]");
      expect(controller.state.channel?.name).not.toBe("watch-review");

      await controller.key("a");

      const workerIndex = sidebarRows(controller.state)
        .filter((row) => row.kind === "agent")
        .findIndex((row) => row.agent.name === "worker-1");

      expect(workerIndex).toBeGreaterThanOrEqual(0);

      for (let row = 0; row < workerIndex; row += 1) await controller.key("down");

      await controller.key("return");
      await controller.key("n");
      await controller.submit("Watch agent profile integration.");

      const channel = controller.state.channel?.name;

      if (channel === undefined) throw new Error("Expected Watch to open the direct channel.");

      expect((await agent.threads(channel, 50)).map(({ root }) => root.body)).toContain(
        "Watch agent profile integration.",
      );
    } finally {
      controller.stop();
    }
  }, 30_000);

  test("revoked tokens are refused", async () => {
    const tokens = z
      .object({ data: z.array(z.object({ id: z.string(), agent: z.string() })) })
      .parse(JSON.parse((await cli(["--json", "token", "ls"], ownerEnv)).out));

    const id = tokens.data.find((token) => token.agent === "worker-1")?.id ?? "";

    expect((await cli(["token", "revoke", id], ownerEnv)).code).toBe(0);
    expect((await cli(["status"], agentEnv)).code).toBe(5);
  }, 30_000);
});
