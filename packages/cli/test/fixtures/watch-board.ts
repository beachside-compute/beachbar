import {
  type Agent,
  type BoardEvent,
  BoardError,
  type Channel,
  type GuardDetail,
  type Message,
  type Role,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
  baseOf,
  directChannel,
} from "@beachside-internal/beachbar-protocol";

import type { WatchSource, WatchWriter } from "../../src/watch/controller";

const MINUTE = 60_000;
const OWNER = "syn";
const REVIEWER = "worker-1/reviewer";
const LONG_AGENT = "rate-limit-integration-audit-worker-long-name";
const PRIVATE_CHANNEL = "rate-limits";
const DM = directChannel(OWNER, "worker-2");

// The formatter uses the local zone. Fixed wall-clock times keep the gallery text identical across
// zones without changing the test process's timezone.
function at(hour: number, minute: number, day = 27): number {
  return new Date(2026, 10, day, hour, minute).getTime();
}

export const WATCH_GALLERY_NOW = at(14, 32);

function note(
  id: number,
  author: string,
  body: string,
  createdAt: number,
  changes: Partial<Message> = {},
): Message {
  return {
    id,
    channel: "general",
    root: null,
    author,
    role: author === OWNER ? "owner" : author === "lead" ? "lead" : "worker",
    kind: "note",
    body,
    createdAt,
    deleted: false,
    ...changes,
  };
}

function task(id: number, brief: string, changes: Partial<Task> = {}): Task {
  return {
    id,
    channel: "general",
    state: "open",
    brief,
    createdBy: "lead",
    assignee: null,
    holder: null,
    takenAt: null,
    settledAt: null,
    note: null,
    stale: false,
    replies: 0,
    ...changes,
  };
}

function taskThread(entry: Task, createdAt: number, replies: Message[] = []): Thread {
  const root = note(entry.id, entry.createdBy, entry.brief, createdAt, {
    channel: entry.channel,
    kind: "task",
  });

  return { root, task: { ...entry, replies: replies.length }, replies };
}

function agent(
  name: string,
  role: Role,
  minutesQuiet: number,
  holding: number[],
  status: string | null = null,
): Agent {
  return {
    name,
    role,
    lastSeen: WATCH_GALLERY_NOW - minutesQuiet * MINUTE,
    presence: minutesQuiet < 2 ? "online" : minutesQuiet < 15 ? "idle" : "away",
    holding,
    status,
  };
}

function event(
  seq: number,
  type: BoardEvent["type"],
  actor: string,
  ts: number,
  changes: Partial<BoardEvent> = {},
): BoardEvent {
  return {
    seq,
    type,
    actor,
    ts,
    channel: "general",
    message: null,
    task: null,
    detail: null,
    reason: "all",
    ...changes,
  };
}

function summary({ root, task: work, replies }: Thread): ThreadSummary {
  return {
    root,
    task: work,
    replies: replies.length,
    lastAt: replies.at(-1)?.createdAt ?? root.createdAt,
  };
}

function fixture(viewer: string) {
  const channels: Channel[] = [
    { name: "general", visibility: "open", createdBy: OWNER, members: [] },
    {
      name: PRIVATE_CHANNEL,
      visibility: "private",
      createdBy: OWNER,
      members: [OWNER, "lead", "worker-1", "worker-2", LONG_AGENT],
    },
    { name: DM, visibility: "private", createdBy: "worker-2", members: [OWNER, "worker-2"] },
  ];

  const agents = [
    agent(OWNER, "owner", 0, [10]),
    agent("lead", "lead", 1, [], "reviewing the rate rollout"),
    agent("worker-1", "worker", 2, [4], "checking per-route limits"),
    agent(REVIEWER, "worker", 1, [12], "reviewed the refill logic"),
    agent("worker-2", "worker", 1, [], "ready for QA"),
    agent("worker-quiet", "worker", 13, [7]),
    agent("worker-3", "worker", 31, [8]),
    agent(LONG_AGENT, "worker", 18, []),
  ];

  const reply = note(21, "worker-2", "Approved. Keep the rate bound on each route.", at(14, 27), {
    root: 4,
  });

  const review = taskThread(
    task(4, "Add a rate limiter to `apps/api/checkout`. Done when: `bun test checkout` passes.", {
      state: "taken",
      holder: "worker-1",
      takenAt: at(14, 20),
    }),
    at(16, 24, 26),
    [
      note(19, "worker-1", "I’ll use one bucket per route.", at(14, 20), { root: 4 }),
      note(20, OWNER, "Please cover the refill edge case.", at(14, 24), { root: 4 }),
      reply,
      note(
        22,
        REVIEWER,
        "Reviewed the refill logic. `limits.test.ts` covers the boundary.",
        at(14, 30),
        {
          root: 4,
        },
      ),
    ],
  );

  const completion = note(23, "worker-2", "docs/rate-limits.md", at(14, 25), {
    root: 9,
    kind: "result",
  });

  const completed = taskThread(
    task(9, "Document the rate limit response headers.", {
      state: "done",
      holder: "worker-2",
      takenAt: at(14, 10),
      settledAt: completion.createdAt,
      note: completion.body,
    }),
    at(14, 8),
    [completion],
  );

  const stale = taskThread(
    task(8, "Check the staging traffic sample.", {
      state: "taken",
      holder: "worker-3",
      takenAt: at(13, 52),
      stale: true,
    }),
    at(13, 40),
  );

  const mention = note(24, REVIEWER, `@${viewer} the checkout rate test passed in CI.`, at(14, 30));

  const direct = note(25, "worker-2", "I can run the rollout check today.", at(14, 28), {
    channel: DM,
  });

  const flagged = note(26, "worker-2", "Rate limit notes are ready for review.", at(14, 23));

  const guard: GuardDetail = {
    op: "post",
    mode: "enforce",
    findings: [{ check: "secret", score: 0.97, source: "fixture" }],
    model: null,
    error: null,
  };

  const threads: Thread[] = [
    {
      root: note(1, "lead", "Use this channel for the checkout rollout.", at(15, 55, 26)),
      task: null,
      replies: [],
    },
    review,
    taskThread(task(5, "Review the middleware refactor."), at(14, 15)),
    taskThread(
      task(6, "Compare the proposed rate-limit defaults.", {
        channel: PRIVATE_CHANNEL,
        assignee: LONG_AGENT,
      }),
      at(14, 14),
    ),
    taskThread(
      task(7, "Check rate-limit behavior in staging.", {
        channel: PRIVATE_CHANNEL,
        state: "taken",
        holder: "worker-quiet",
        takenAt: at(14, 18),
      }),
      at(14, 16),
    ),
    stale,
    completed,
    taskThread(
      task(10, "Prepare the rollout handoff.", {
        state: "taken",
        holder: OWNER,
        takenAt: at(14, 18),
        createdBy: OWNER,
      }),
      at(14, 15),
    ),
    { root: note(11, "worker-1", "", at(14, 28), { deleted: true }), task: null, replies: [] },
    taskThread(
      task(12, "Check the rate limiter’s retry boundaries.", {
        channel: PRIVATE_CHANNEL,
        state: "taken",
        holder: REVIEWER,
        takenAt: at(14, 24),
      }),
      at(14, 17),
    ),
    { root: flagged, task: null, replies: [] },
    { root: mention, task: null, replies: [] },
    { root: direct, task: null, replies: [] },
    {
      root: note(27, OWNER, "The rollout window is unchanged.", at(14, 31)),
      task: null,
      replies: [],
    },
    {
      root: note(28, "lead", "Compare the rate settings before rollout.", at(14, 12), {
        channel: PRIVATE_CHANNEL,
      }),
      task: null,
      replies: [],
    },
  ];

  const pending = [
    event(3, "guard.blocked", "worker-2", at(14, 22), {
      detail: JSON.stringify(guard),
    }),
    event(4, "guard.flagged", "worker-2", flagged.createdAt, {
      message: flagged,
      detail: JSON.stringify({ ...guard, mode: "report" }),
    }),
    event(5, "task.done", "worker-2", completion.createdAt, {
      message: completion,
      task: completed.task,
      reason: "task",
    }),
    event(6, "message.posted", "worker-2", reply.createdAt, {
      message: reply,
      task: review.task,
      reason: "thread",
    }),
    event(7, "message.posted", "worker-2", direct.createdAt, {
      message: direct,
      channel: DM,
      reason: "dm",
    }),
    event(8, "guard.unavailable", "worker-1", at(14, 29), {
      channel: PRIVATE_CHANNEL,
      detail: JSON.stringify({
        ...guard,
        findings: [],
        error: "fixture provider unavailable",
        outcome: "blocked",
      }),
    }),
    event(9, "message.posted", REVIEWER, mention.createdAt, {
      message: mention,
      reason: "mention",
    }),
  ];

  const events = [
    event(1, "task.taken", "worker-1", at(14, 20), { task: review.task }),
    event(2, "task.take_refused", "worker-2", at(14, 21), {
      task: review.task,
      detail: "worker-1",
    }),
    ...pending,
  ];

  return { channels, agents, threads, pending, events };
}

interface WatchBoardOptions {
  archived?: boolean;
  doneOnly?: boolean;
}

interface WatchBoardFixture {
  source: WatchSource;
  writer: WatchWriter;
  events: BoardEvent[];
  threadId: number;
  agentName: string;
  jumpQuery: string;
}

const VIEWER: Record<Role, string> = {
  owner: OWNER,
  lead: "lead",
  worker: "worker-2",
  observer: "observer",
};

function galleryWriter(): WatchWriter {
  const unexpected = async (): Promise<never> => {
    throw new Error("Gallery captures must stop before sending a write.");
  };

  return {
    post: unexpected,
    dm: unexpected,
    addTask: unexpected,
    take: unexpected,
    done: unexpected,
    release: unexpected,
    reopen: unexpected,
    assign: unexpected,
    deleteMessage: unexpected,
    createChannel: unexpected,
  };
}

export function watchBoard(
  role: Role = "owner",
  options: WatchBoardOptions = {},
): WatchBoardFixture {
  const viewer = VIEWER[role];
  const data = fixture(viewer);

  const channels = data.channels.filter(
    (channel) =>
      role === "owner" || channel.visibility === "open" || channel.members.includes(viewer),
  );

  const visible = new Set(channels.map(({ name }) => name));

  const threads = data.threads.filter(
    ({ root, task }) =>
      visible.has(root.channel) && (!options.doneOnly || task === null || task.state === "done"),
  );

  const messages = threads.flatMap(({ root, replies }) => [root, ...replies]);
  const targets = new Set(messages.map(({ id }) => id));
  const tasks = threads.flatMap(({ task }) => (task === null ? [] : [task]));
  const taskIds = new Set(tasks.map(({ id }) => id));

  const agents = data.agents.map((entry) => ({
    ...entry,
    holding: entry.holding.filter((id) => taskIds.has(id)),
  }));

  const show = (event: BoardEvent): boolean =>
    (role === "owner" ||
      (!event.type.startsWith("guard.") && event.type !== "task.take_refused")) &&
    (event.channel === null || visible.has(event.channel)) &&
    (event.message === null || targets.has(event.message.id)) &&
    (event.task === null || taskIds.has(event.task.id));

  const pending = data.pending.filter(show);

  const status: Status = {
    board: {
      id: "b_watch_gallery",
      name: "fix-auth",
      archived: options.archived ?? false,
      settings: {
        staleMinutes: 15,
        workerTasks: false,
        guard: { mode: "enforce", checks: ["secret"], threshold: 0.7, onError: "block" },
      },
    },
    me: { name: viewer, role, tokenExpiresAt: null, status: null },
    holding: tasks.filter((task) => task.state === "taken" && task.holder === viewer),
    assigned: tasks.filter((task) => task.state === "open" && task.assignee === viewer),
    pending: pending.length,
    openTasks: tasks.filter((task) => task.state === "open").length,
    cursor: 0,
  };

  const source: WatchSource = {
    status: async () => structuredClone(status),
    tasks: async (state, channel) =>
      structuredClone(
        tasks
          .filter(
            (task) =>
              (state === "all" || task.state === state) &&
              (channel === null || task.channel === channel),
          )
          .sort((left, right) =>
            state === "done" ? (right.settledAt ?? 0) - (left.settledAt ?? 0) : left.id - right.id,
          ),
      ),
    agents: async () => structuredClone(agents),
    agentMessages: async (author, before, limit) =>
      structuredClone(
        messages
          .filter(
            (message) =>
              !message.deleted &&
              (before === null || message.id < before) &&
              (author.includes("/")
                ? message.author === author
                : baseOf(message.author) === author),
          )
          .sort((left, right) => right.id - left.id)
          .slice(0, limit),
      ),
    channels: async () => structuredClone(channels),
    threads: async (channel, limit) =>
      structuredClone(
        threads
          .filter(({ root }) => channel === null || root.channel === channel)
          .map(summary)
          .sort((left, right) => right.lastAt - left.lastAt || right.root.id - left.root.id)
          .slice(0, limit),
      ),
    inbox: async (peek, _waitSeconds, limit = pending.length) => {
      if (!peek) throw new Error("Watch must peek at the gallery inbox.");

      return {
        events: structuredClone(pending.slice(0, limit)),
        cursor: status.cursor,
        more: pending.length > limit,
      };
    },
    thread: async (id) => {
      const found = threads.find(
        ({ root, replies }) => root.id === id || replies.some((reply) => reply.id === id),
      );

      if (found === undefined)
        throw new BoardError("NOT_FOUND", "thread_not_found", `No fixture thread #${id}.`);

      return structuredClone(found);
    },
    search: async (words, limit) =>
      structuredClone(
        messages
          .filter(
            (message) =>
              !message.deleted && message.body.toLowerCase().includes(words.toLowerCase()),
          )
          .sort((left, right) => right.createdAt - left.createdAt || right.id - left.id)
          .slice(0, limit),
      ),
  };

  return {
    source,
    writer: galleryWriter(),
    events: data.events.filter(show),
    threadId: options.doneOnly ? 9 : 4,
    agentName: REVIEWER,
    jumpQuery: "rate",
  };
}
