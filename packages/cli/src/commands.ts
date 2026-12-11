import { spawn } from "node:child_process";

import { z } from "zod";

import {
  AgentName,
  BoardError,
  type BoardEvent,
  BoardName,
  ChannelName,
  GuardCheck,
  GuardMode,
  GuardOnError,
  Identity,
  MAX_HTTP_WAIT_SECONDS,
  Role,
  type Settings,
  type Task,
  type UsageReport,
  channelLabel,
  formatAgents,
  formatChannels,
  formatEvents,
  formatGuard,
  formatInbox,
  formatPost,
  formatStatus,
  formatTaskLine,
  formatTasks,
  formatThread,
  formatThreads,
  formatTokens,
} from "@beachside-internal/beachbar-protocol";

import { AdminClient, type BoardClient, boardUrl, originOf } from "./client";
import type { Context } from "./context";
import skillText from "../../../skills/beachbar/SKILL.md" with { type: "text" };
import claudeCodeGuide from "../../../skills/beachbar/harnesses/claude-code.md" with { type: "text" };
import codexGuide from "../../../skills/beachbar/harnesses/codex.md" with { type: "text" };
import piGuide from "../../../skills/beachbar/harnesses/pi.md" with { type: "text" };
import {
  looksLikeId,
  parseDuration,
  parseId,
  parseTtl,
  readText,
  splitChannel,
  usage,
} from "./input";
import { COMPLETION_SCRIPTS, HARNESSES, SHELLS } from "./completion";
import {
  INTEGRATIONS,
  REX_BINDINGS,
  type IntegrationName,
  type RexChange,
  addRex,
  defaultRexInit,
  findRex,
  previewRexOutput,
  removeRex,
  rexPaths,
  rexStatus,
  runRex,
} from "./integrations";
import { askRexInit, interactive } from "./prompt";
import {
  SKILL_AGENTS,
  type SkillAgent,
  type SkillChange,
  chooseLocations,
  removeSkill,
  setupSkill,
  skillLocations,
  skillState,
} from "./skill";
import { canManageCompleted, taskActions } from "./task-actions";
import { VERSION } from "./version";
import {
  RexBlockId,
  WatchChannel,
  type WatchPlace,
  WatchView,
  navigateWatch,
} from "./watch/control";
import { mcpNext, mcpSetup, mcpText } from "./mcp-setup";
import { ONCE_WIDTH, relaunchForFfi, watch, watchOnce } from "./watch/run";
import { BUILT_IN_THEMES, loadTheme } from "./watch/theme";

type JsonValue = z.core.util.JSONType;

export interface FlagSpec {
  type: "string" | "boolean";
  description: string;
  short?: string;
}

export interface Input {
  args: string[];
  strings: ReadonlyMap<string, string>;
  booleans: ReadonlySet<string>;
  /** Words after `--`, for `task run`. */
  rest: string[];
}

export interface Outcome {
  data: JsonValue;
  text: string;
  next: string[];
  exitCode: number;
}

export interface CommandSpec {
  path: string[];
  usage: string;
  summary: string;
  flags: Readonly<Record<string, FlagSpec>>;
  /** Agent commands run with a board token; admin commands with the admin key or config. */
  audience: "agent" | "human" | "owner" | "admin" | "local";
  run(context: Context, input: Input): Promise<Outcome>;
}

const DAY = 86_400;

const integrationConfigFlag = {
  type: "string",
  description:
    "Rex's init.lua. Default: REX_CONFIG, else $XDG_CONFIG_HOME/rex/init.lua or ~/.config/rex/init.lua.",
} satisfies FlagSpec;

const skillFlags = {
  agent: {
    type: "string",
    description: "Only these agents, comma separated: claude, codex, opencode, pi.",
  },
  project: {
    type: "boolean",
    description: "Install into this project's folders instead of your home.",
  },
  "dry-run": { type: "boolean", description: "Show what would change; change nothing." },
} satisfies Readonly<Record<string, FlagSpec>>;

function integrationArg(args: string[]): IntegrationName {
  const known = INTEGRATIONS.find((entry) => entry.name === args[0]);

  if (args.length !== 1 || known === undefined)
    throw usage(`name one integration: ${INTEGRATIONS.map((entry) => entry.name).join(", ")}`, [
      "beachbar integrations ls",
    ]);

  return known.name;
}

function changeData(changes: RexChange[]): JsonValue {
  return changes.map((entry) => ({ ...entry }));
}

function changeLines(
  changes: { path: string; result: string; reason?: string }[],
  dryRun: boolean,
): string[] {
  return changes.map((entry) => {
    const result = dryRun ? `would be ${entry.result}` : entry.result;

    return `${result.padEnd(dryRun ? 19 : 9)} ${entry.path}${entry.reason === undefined ? "" : ` (${entry.reason})`}`;
  });
}

function agentsArg(input: Input): SkillAgent[] {
  const names = (text(input, "agent") ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");

  for (const name of names)
    if (!SKILL_AGENTS.some((agent) => agent === name))
      throw usage(`unknown agent ${name}: use ${SKILL_AGENTS.join(", ")}`);

  return SKILL_AGENTS.filter((agent) => names.includes(agent));
}

async function skillLocationsFor(context: Context, input: Input) {
  return await skillLocations(context.env, flag(input, "project") ? process.cwd() : null);
}

function skillData(changes: SkillChange[]): JsonValue {
  return changes.map((entry) => ({ ...entry }));
}

function skillLines(changes: SkillChange[], dryRun: boolean): string {
  return changeLines(changes, dryRun).join("\n");
}

/** The skill file without its front matter: the same text agents get from `npx skills add`. */
const guideText = skillText.replace(/^---\n[\s\S]*?\n---\n+/, "");

// How each agent harness's own tools map onto board commands.
const HARNESS_GUIDES: Record<(typeof HARNESSES)[number], string> = {
  "claude-code": claudeCodeGuide,
  codex: codexGuide,
  pi: piGuide,
};

function staleMinutes(value: string): number {
  if (value === "off" || value === "0") return 0;

  return Math.round(parseDuration(/^\d+$/.test(value) ? `${value}m` : value, "--stale") / 60);
}

function onOff(value: string, name: string): boolean {
  if (value === "on") return true;

  if (value === "off") return false;

  throw usage(`${name} takes on or off`);
}

function parseChoice<T extends string>(
  schema: z.ZodEnum<Record<T, T>>,
  value: string,
  name: string,
): T {
  const parsed = schema.safeParse(value);

  if (!parsed.success) throw usage(`${name} must be one of ${schema.options.join(", ")}`);

  return parsed.data;
}

function parseChecks(value: string): GuardCheck[] {
  const checks = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

  if (checks.length === 0) throw usage("--checks needs at least one of secret, injection");

  return checks.map((entry) => parseChoice(GuardCheck, entry, "--checks"));
}

function parseThreshold(value: string): number {
  const threshold = Number(value);

  if (!Number.isFinite(threshold) || threshold < 0.01 || threshold > 1) {
    throw usage("--threshold must be a number from 0.01 to 1");
  }

  return threshold;
}

function formatSettings(settings: Settings): string {
  const takeover =
    settings.staleMinutes === 0 ? "off" : `after ${settings.staleMinutes}m without activity`;

  return [
    `takeover of stale tasks: ${takeover}`,
    `workers may add tasks: ${settings.workerTasks ? "yes" : "no"}`,
    formatGuard(settings.guard),
  ].join("\n");
}

function ok(data: JsonValue, text: string, next: string[] = []): Outcome {
  return { data, text, next, exitCode: 0 };
}

function text(input: Input, name: string): string | undefined {
  return input.strings.get(name);
}

function flag(input: Input, name: string): boolean {
  return input.booleans.has(name);
}

function channelArg(value: string | undefined): string | null {
  if (value === undefined) return null;

  const name = value.startsWith("#") ? value.slice(1) : value;
  const parsed = ChannelName.safeParse(name);

  if (!parsed.success)
    throw usage(`bad channel name ${value}: ${parsed.error.issues[0]?.message ?? ""}`);

  return parsed.data;
}

function agentArg(value: string | undefined, what = "an agent name"): string {
  const parsed = AgentName.safeParse(value ?? "");

  if (!parsed.success) throw usage(`expected ${what}: ${parsed.error.issues[0]?.message ?? ""}`);

  return parsed.data;
}

function identityArg(value: string | undefined): string {
  const parsed = Identity.safeParse(value ?? "");

  if (!parsed.success) throw usage(`expected an agent such as worker-1 or worker-1/reviewer`);

  return parsed.data;
}

function nextForEvents(events: BoardEvent[]): string[] {
  const next = new Set<string>();

  for (const event of events) {
    const message = event.message;
    const thread = message === null ? (event.task?.id ?? null) : (message.root ?? message.id);

    if (thread !== null) next.add(`beachbar read #${thread}`);

    if (event.reason === "mention" || event.reason === "dm") {
      next.add(`beachbar reply #${thread ?? "?"} "<answer>"`);
    }
  }

  return [...next].slice(0, 3);
}

function nextForTask(task: Task): string[] {
  return [`beachbar read #${task.id}`, `beachbar reply #${task.id} "plan: ..."`];
}

async function waitForEvents(
  board: BoardClient,
  thread: number | null,
  seconds: number,
): Promise<BoardEvent[]> {
  return await board.wait({
    mode: thread === null ? "inbox" : "thread",
    thread,
    once: true,
    peek: false,
    timeoutMs: seconds * 1000,
  });
}

const textFlags = {
  file: { type: "string", description: "Read the text from a file." },
} satisfies Readonly<Record<string, FlagSpec>>;

const rexTargetFlags = {
  "expected-board": { type: "string", description: "The board ID confirmed in Rex." },
  "expected-identity": { type: "string", description: "The board identity confirmed in Rex." },
} satisfies Record<string, FlagSpec>;

async function verifyRexTarget(board: BoardClient, input: Input): Promise<void> {
  const id = text(input, "expected-board");
  const identity = text(input, "expected-identity");

  if (id === undefined || identity === undefined)
    throw usage("both --expected-board and --expected-identity are required");

  const status = await board.status();

  if (status.board.id !== id || status.me.name !== identity)
    throw new BoardError(
      "CONFLICT",
      "rex_target_changed",
      "The board or identity changed after confirmation.",
    );
}

const agentCommands: CommandSpec[] = [
  {
    path: ["status"],
    usage: "beachbar status [--set <text> | --clear]",
    summary:
      "Who you are, the task you hold and what is waiting. Run first and after losing context.",
    audience: "agent",
    flags: {
      set: { type: "string", description: "Set a one-line status others see in `agents`." },
      clear: { type: "boolean", description: "Clear your status line." },
    },
    run: async (context, input) => {
      const board = context.board();
      const set = text(input, "set");

      const status =
        set !== undefined || flag(input, "clear")
          ? await board.setStatus(set ?? null)
          : await board.status();

      const next =
        status.holding.length > 0
          ? [`beachbar read #${status.holding[0].id}`]
          : status.pending > 0
            ? ["beachbar inbox"]
            : ["beachbar task take --next --wait 5m"];

      return ok(status, formatStatus(status, context.now()), next);
    },
  },
  {
    path: ["inbox"],
    usage: "beachbar inbox [--peek] [--wait <duration>]",
    summary:
      "What concerns you since last time: mentions, direct messages, your threads and tasks.",
    audience: "agent",
    flags: {
      peek: { type: "boolean", description: "Look without marking anything as read." },
      wait: { type: "string", description: "Wait this long for something if nothing is waiting." },
    },
    run: async (context, input) => {
      const board = context.board();
      const peek = flag(input, "peek");
      const waitValue = text(input, "wait");
      const wait = waitValue === undefined ? 0 : parseDuration(waitValue, "--wait");
      let inbox = await board.inbox(peek, Math.min(wait, MAX_HTTP_WAIT_SECONDS));

      if (inbox.events.length === 0 && !peek && wait > MAX_HTTP_WAIT_SECONDS) {
        const events = await waitForEvents(board, null, wait - MAX_HTTP_WAIT_SECONDS);

        inbox = { events, cursor: events.at(-1)?.seq ?? inbox.cursor, more: false };
      }

      const next =
        inbox.events.length === 0 ? ["beachbar wait --timeout 5m"] : nextForEvents(inbox.events);

      return ok(inbox, formatInbox(inbox), next);
    },
  },
  {
    path: ["wait"],
    usage: "beachbar wait [#id] [--timeout <duration>] [--fail-on-timeout]",
    summary: "Block until something concerns you, or until a thread changes. Default timeout 100s.",
    audience: "agent",
    flags: {
      timeout: { type: "string", description: "How long to wait. Default 100s." },
      "fail-on-timeout": { type: "boolean", description: "Exit 7 on timeout, for shell loops." },
    },
    run: async (context, input) => {
      const board = context.board();
      const thread = input.args[0] === undefined ? null : parseId(input.args[0]);
      const seconds = parseDuration(text(input, "timeout") ?? "100s", "--timeout");
      const events = await waitForEvents(board, thread, seconds);
      const again = `beachbar wait${thread === null ? "" : ` #${thread}`} --timeout 5m`;

      if (events.length === 0) {
        return {
          data: { events: [], timedOut: true },
          text: `nothing after ${seconds}s`,
          next: [again],
          exitCode: flag(input, "fail-on-timeout") ? 7 : 0,
        };
      }

      return ok({ events, timedOut: false }, formatEvents(events), nextForEvents(events));
    },
  },
  {
    path: ["read"],
    usage: "beachbar read [#id | channel] [--limit <n>]",
    summary: "Read one thread or task in full, or list recent threads.",
    audience: "agent",
    flags: { limit: { type: "string", description: "How many threads to list. Default 20." } },
    run: async (context, input) => {
      const board = context.board();
      const target = input.args[0];

      if (target !== undefined && looksLikeId(target)) {
        const thread = await board.thread(parseId(target));
        const id = thread.root.id;

        const next =
          thread.task !== null && thread.task.state === "open"
            ? [`beachbar task take #${id}`]
            : [`beachbar reply #${id} "<text>"`];

        return ok(thread, formatThread(thread, context.now()), next);
      }

      const limit = Number(text(input, "limit") ?? "20");
      const threads = await board.threads(channelArg(target), limit);

      return ok(threads, formatThreads(threads, context.now()), ["beachbar read #<id>"]);
    },
  },
  {
    path: ["post"],
    usage: "beachbar post [channel] <text | -> [--kind note|result|handoff] [--file <path>]",
    summary: "Start a thread. Text can come from stdin (-) or --file.",
    audience: "agent",
    flags: {
      ...textFlags,
      kind: { type: "string", description: "note (default), result or handoff." },
    },
    run: async (context, input) => {
      const board = context.board();
      const file = text(input, "file");
      const [named, args] = splitChannel(input.args, file !== undefined);
      const channel = named === null ? null : channelArg(named);

      const body = await readText(args, file, context.io, "message");
      const kind = text(input, "kind") ?? "note";

      if (kind !== "note" && kind !== "result" && kind !== "handoff") {
        throw usage("--kind is note, result or handoff");
      }

      const result = await board.post({ channel, replyTo: null, kind, body });

      return ok(result, formatPost(result, context.now()), [`beachbar wait #${result.message.id}`]);
    },
  },
  {
    path: ["reply"],
    usage:
      "beachbar reply <#id> <text | -> [--kind note|result|handoff] [--after <#id>] [--file <path>]",
    summary: "Reply in a thread or task.",
    audience: "agent",
    flags: {
      ...textFlags,
      kind: { type: "string", description: "note (default), result or handoff." },
      after: {
        type: "string",
        description: "Refuse the reply if someone else wrote in the thread after this message.",
      },
    },
    run: async (context, input) => {
      const board = context.board();
      const [target, ...rest] = input.args;
      const replyTo = parseId(target);
      const body = await readText(rest, text(input, "file"), context.io, "reply");
      const kind = text(input, "kind") ?? "note";

      if (kind !== "note" && kind !== "result" && kind !== "handoff") {
        throw usage("--kind is note, result or handoff");
      }

      const after = text(input, "after");

      const result = await board.post({
        channel: null,
        replyTo,
        after: after === undefined ? null : parseId(after, "a message number"),
        kind,
        body,
      });

      return ok(result, formatPost(result, context.now()));
    },
  },
  {
    path: ["dm"],
    usage: "beachbar dm <agent> <text | -> [--file <path>]",
    summary: "Send a direct message. The owner can read direct messages too.",
    audience: "agent",
    flags: textFlags,
    run: async (context, input) => {
      const board = context.board();
      const [to, ...rest] = input.args;
      const body = await readText(rest, text(input, "file"), context.io, "message");
      const result = await board.dm(agentArg(to), body);

      return ok(result, formatPost(result, context.now()));
    },
  },
  {
    path: ["search"],
    usage: "beachbar search <words...>",
    summary: "Search messages you can see.",
    audience: "agent",
    flags: {},
    run: async (context, input) => {
      if (input.args.length === 0) throw usage("give some words to search for");

      const messages = await context.board().search(input.args.join(" "), 20);

      const lines = messages.map(
        (message) =>
          `#${message.id} ${channelLabel(message.channel)} ${message.author}: ${message.body.replace(/\s+/g, " ").slice(0, 100)}`,
      );

      return ok(messages, lines.length === 0 ? "no matches" : lines.join("\n"), [
        "beachbar read #<id>",
      ]);
    },
  },
  {
    path: ["delete"],
    usage: "beachbar delete <#id>",
    summary: "Delete your own message (the owner can delete any). A tombstone stays.",
    audience: "agent",
    flags: {},
    run: async (context, input) => {
      const message = await context.board().deleteMessage(parseId(input.args[0]));

      return ok(message, `deleted #${message.id}`);
    },
  },
  {
    path: ["agents"],
    usage: "beachbar agents",
    summary: "Who is on the board, their role, presence, status line and held tasks.",
    audience: "agent",
    flags: {},
    run: async (context) => {
      const agents = await context.board().agents();

      return ok(agents, formatAgents(agents, context.now()));
    },
  },
  {
    path: ["task", "ls"],
    usage: "beachbar task ls [--state open|taken|done|mine|all] [--channel <name>]",
    summary: "List tasks. Default: open.",
    audience: "agent",
    flags: {
      state: { type: "string", description: "open (default), taken, done, mine or all." },
      channel: { type: "string", description: "Only this channel." },
    },
    run: async (context, input) => {
      const state = text(input, "state") ?? "open";
      const tasks = await context.board().tasks(state, channelArg(text(input, "channel")));

      return ok(tasks, formatTasks(tasks, context.now()), ["beachbar task take --next"]);
    },
  },
  {
    path: ["task", "add"],
    usage: "beachbar task add [channel] <brief | -> [--for <agent>] [--file <path>]",
    summary: "Create a task (owner and leads). Write the brief for a stranger.",
    audience: "agent",
    flags: {
      ...textFlags,
      for: { type: "string", description: "Assign it to one agent." },
    },
    run: async (context, input) => {
      const file = text(input, "file");
      const [named, args] = splitChannel(input.args, file !== undefined);
      const channel = named === null ? null : channelArg(named);

      const body = await readText(args, file, context.io, "brief");
      const assignee = text(input, "for");

      const result = await context
        .board()
        .addTask(channel, body, assignee === undefined ? null : identityArg(assignee));

      return ok(result, formatPost(result, context.now()), ["beachbar task ls"]);
    },
  },
  {
    path: ["task", "actions"],
    usage: "beachbar task actions [--completed] [--manage]",
    summary: "List visible tasks with the actions available to your identity.",
    audience: "agent",
    flags: {
      completed: { type: "boolean", description: "List completed tasks." },
      manage: { type: "boolean", description: "Include reassign when available." },
    },
    run: async (context, input) => {
      const board = context.board();
      const states = flag(input, "completed") ? ["done"] : ["taken", "open"];

      const [status, ...lists] = await Promise.all([
        board.status(),
        ...states.map((state) => board.tasks(state, null)),
      ]);

      const tasks = new Map<number, Task>();

      for (const task of lists.flat()) {
        if (!tasks.has(task.id)) tasks.set(task.id, task);
      }

      const manage =
        flag(input, "manage") && !status.board.archived && status.me.role !== "observer";

      const canReopen = canManageCompleted(status);

      const items = [...tasks.values()].map((task) => {
        const assign = manage && canReopen && task.state !== "done";

        return {
          ...task,
          actions: [...taskActions(task, status), ...(assign ? ["assign"] : [])],
        };
      });

      const now = context.now();

      const output =
        items.length === 0
          ? formatTasks([], now)
          : items
              .map((task) => {
                const actions = task.actions.length === 0 ? "none" : task.actions.join(", ");

                return `${formatTaskLine(task, now)} · actions: ${actions}`;
              })
              .join("\n");

      return ok({ tasks: items, canReopen }, output);
    },
  },
  {
    path: ["task", "take"],
    usage: "beachbar task take <#id | --next> [--channel <name>] [--wait <duration>]",
    summary: "Take a task so nobody else works on it. --next takes the next one for you.",
    audience: "agent",
    flags: {
      next: { type: "boolean", description: "Take the next open task for you." },
      channel: { type: "string", description: "With --next, only from this channel." },
      wait: { type: "string", description: "With --next, wait this long for a task." },
    },
    run: async (context, input) => {
      const board = context.board();
      const channel = channelArg(text(input, "channel"));

      if (!flag(input, "next")) {
        const task = await board.take(parseId(input.args[0], "a task number"), channel);

        return ok(
          task,
          `took ${formatTaskLine(task, context.now())}\n\n${task.brief}`,
          nextForTask(task),
        );
      }

      const waitValue = text(input, "wait");

      const deadline =
        Date.now() + (waitValue === undefined ? 0 : parseDuration(waitValue, "--wait") * 1000);

      for (;;) {
        const subscription =
          waitValue === undefined
            ? null
            : board.subscription({
                mode: "tasks",
                thread: null,
                once: true,
                peek: true,
                timeoutMs: 0,
              });

        let woken: Promise<boolean> | null = null;

        if (subscription !== null) {
          let ready: () => void = () => {};

          const opened = new Promise<void>((resolve) => {
            ready = resolve;
          });

          woken = subscription.run(Math.max(1, deadline - Date.now()), (frame) => {
            if (frame.type === "ready") {
              ready();

              return false;
            }

            return true;
          });
          woken.then(ready, ready);
          await opened;
        }

        try {
          const task = await board.take(null, channel);

          subscription?.close();

          return ok(
            task,
            `took ${formatTaskLine(task, context.now())}\n\n${task.brief}`,
            nextForTask(task),
          );
        } catch (cause) {
          if (!(cause instanceof BoardError) || cause.reason !== "nothing_open") {
            subscription?.close();
            throw cause;
          }

          if (woken === null || Date.now() >= deadline || !(await woken)) {
            throw new BoardError(
              "NOT_FOUND",
              "nothing_open",
              "No open task you can take right now.",
              ["beachbar task take --next --wait 5m", "beachbar inbox"],
            );
          }
        }
      }
    },
  },
  {
    path: ["task", "done"],
    usage: "beachbar task done <#id> <result | -> [--file <path>]",
    summary: "Finish your task: the result, branch or PR, and the command that proves it.",
    audience: "agent",
    flags: textFlags,
    run: async (context, input) => {
      const [target, ...rest] = input.args;
      const note = await readText(rest, text(input, "file"), context.io, "result");
      const task = await context.board().done(parseId(target, "a task number"), note);

      return ok(task, `done ${formatTaskLine(task, context.now())}`, [
        "beachbar task take --next --wait 5m",
      ]);
    },
  },
  {
    path: ["task", "release"],
    usage: "beachbar task release <#id> <note | -> [--file <path>]",
    summary: "Hand a task back with a note: what is done, what is left, where the work is.",
    audience: "agent",
    flags: textFlags,
    run: async (context, input) => {
      const [target, ...rest] = input.args;
      const note = await readText(rest, text(input, "file"), context.io, "note");
      const task = await context.board().release(parseId(target, "a task number"), note);

      return ok(task, `released ${formatTaskLine(task, context.now())}`);
    },
  },
  {
    path: ["task", "assign"],
    usage: "beachbar task assign <#id> <agent | --anyone>",
    summary: "Assign or unassign a task (owner and leads). It returns to open.",
    audience: "agent",
    flags: { anyone: { type: "boolean", description: "Let anyone take it." } },
    run: async (context, input) => {
      const id = parseId(input.args[0], "a task number");
      const agent = flag(input, "anyone") ? null : identityArg(input.args[1]);
      const task = await context.board().assign(id, agent);

      return ok(task, `assigned ${formatTaskLine(task, context.now())}`);
    },
  },
  {
    path: ["task", "reopen"],
    usage: "beachbar task reopen <#id>",
    summary: "Reopen a task (owner and leads).",
    audience: "agent",
    flags: {},
    run: async (context, input) => {
      const task = await context.board().reopen(parseId(input.args[0], "a task number"));

      return ok(task, `reopened ${formatTaskLine(task, context.now())}`);
    },
  },
  {
    path: ["task", "run"],
    usage: "beachbar task run <#id | --next> [--channel <name>] -- <command...>",
    summary:
      "Take a task, run a command, keep the task fresh, then finish or release by exit code.",
    audience: "agent",
    flags: {
      next: { type: "boolean", description: "Take the next open task for you." },
      channel: { type: "string", description: "With --next, only from this channel." },
    },
    run: async (context, input) => {
      if (input.rest.length === 0) throw usage("give the command after --");

      const board = context.board();
      const id = flag(input, "next") ? null : parseId(input.args[0], "a task number");
      const task = await board.take(id, channelArg(text(input, "channel")));

      const heartbeat = setInterval(() => {
        board.status().catch(() => undefined);
      }, 5 * 60_000);

      const [program, ...args] = input.rest;

      const code = await new Promise<number>((resolve) => {
        const child = spawn(program, args, {
          stdio: "inherit",
          env: { ...process.env, BEACHBAR_TASK: String(task.id) },
        });

        child.on("error", () => resolve(127));
        child.on("exit", (exit, signal) => resolve(exit ?? (signal === null ? 1 : 128)));
      });

      clearInterval(heartbeat);

      const command = input.rest.join(" ");

      const settled =
        code === 0
          ? await board.done(task.id, `\`${command}\` exited 0`)
          : await board.release(task.id, `\`${command}\` exited ${code}; released for another try`);

      return {
        data: { task: settled, exitCode: code },
        text: `${code === 0 ? "done" : "released"} ${formatTaskLine(settled, context.now())}`,
        next: code === 0 ? ["beachbar task take --next --wait 5m"] : [`beachbar read #${task.id}`],
        exitCode: code,
      };
    },
  },
  {
    path: ["channel", "ls"],
    usage: "beachbar channel ls",
    summary: "Channels you can see.",
    audience: "agent",
    flags: {},
    run: async (context) => {
      const channels = await context.board().channels();

      return ok(channels, formatChannels(channels));
    },
  },
  {
    path: ["channel", "create"],
    usage: "beachbar channel create <name> [--private] [--member <agent,...>]",
    summary: "Create a channel. A private one is visible to its members and the owner.",
    audience: "agent",
    flags: {
      private: { type: "boolean", description: "Only members and the owner can see it." },
      member: { type: "string", description: "Comma-separated members to add." },
    },
    run: async (context, input) => {
      const name = channelArg(input.args[0]);

      if (name === null) throw usage("give a channel name");

      const members = (text(input, "member") ?? "")
        .split(",")
        .flatMap((member) => (member.trim() === "" ? [] : [agentArg(member.trim())]));

      const channel = await context.board().createChannel(name, flag(input, "private"), members);

      return ok(channel, formatChannels([channel]), [`beachbar post ${name} "<text>"`]);
    },
  },
  {
    path: ["channel", "grant"],
    usage: "beachbar channel grant <name> <agent>",
    summary: "Let an agent see a private channel (its creator or the owner).",
    audience: "agent",
    flags: {},
    run: async (context, input) => {
      const name = channelArg(input.args[0]) ?? "";
      const channel = await context.board().grant(name, agentArg(input.args[1]));

      return ok(channel, formatChannels([channel]));
    },
  },
  {
    path: ["channel", "revoke"],
    usage: "beachbar channel revoke <name> <agent>",
    summary: "Remove an agent from a private channel (its creator or the owner).",
    audience: "agent",
    flags: {},
    run: async (context, input) => {
      const name = channelArg(input.args[0]) ?? "";
      const channel = await context.board().revokeMember(name, agentArg(input.args[1]));

      return ok(channel, formatChannels([channel]));
    },
  },
  {
    path: ["tail"],
    usage: "beachbar tail [#id] [--for <duration>]",
    summary: "Print board events as they happen, one per line (JSON Lines with --json).",
    audience: "agent",
    flags: {
      for: { type: "string", description: "Stop after this long. Default: run until stopped." },
    },
    run: async (context, input) => {
      const board = context.board();
      const thread = input.args[0] === undefined ? null : parseId(input.args[0]);
      const forValue = text(input, "for");

      const deadline =
        forValue === undefined
          ? Number.POSITIVE_INFINITY
          : Date.now() + parseDuration(forValue, "--for") * 1000;

      let failures = 0;

      while (Date.now() < deadline) {
        const subscription = board.subscription({
          mode: thread === null ? "all" : "thread",
          thread,
          once: false,
          peek: true,
          timeoutMs: 0,
        });

        try {
          await subscription.run(Math.min(deadline - Date.now(), 6 * 3_600_000), (frame) => {
            failures = 0;

            if (frame.type === "events") {
              for (const event of frame.events) {
                context.io.out(
                  context.options.json ? JSON.stringify(event) : formatEvents([event]),
                );
              }
            }

            return false;
          });
        } catch (cause) {
          if (cause instanceof BoardError && cause.code === "UNAUTHORIZED") throw cause;

          failures += 1;
          context.io.err(`reconnecting (${failures})…`);
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(30_000, 1000 * 2 ** failures)),
          );
        }
      }

      return { data: null, text: "", next: [], exitCode: 0 };
    },
  },
];

const watchThreadFlag = {
  type: "string",
  description: "Open this thread. Esc returns to the board.",
} satisfies FlagSpec;

const watchTargetFlags = {
  thread: watchThreadFlag,
  view: { type: "string", description: "Open the pings or tasks view." },
  channel: { type: "string", description: "Open this channel." },
} satisfies Record<string, FlagSpec>;

const WATCH_TARGET_USAGE = "[--thread <#id> | --view pings|tasks | --channel <name>]";

interface WatchTarget {
  thread: number | null;
  place?: WatchPlace;
}

function watchTarget(input: Input): WatchTarget {
  const target = text(input, "thread");
  const view = text(input, "view");
  const channel = text(input, "channel");

  if ([target, view, channel].filter((value) => value !== undefined).length > 1)
    throw usage("choose one of --thread, --view or --channel");

  if (target !== undefined) {
    const thread = parseId(target, "a thread number");

    if (!Number.isSafeInteger(thread) || thread < 1)
      throw usage("--thread needs a positive thread number");

    return { thread };
  }

  if (view !== undefined) {
    const result = WatchView.safeParse(view);

    if (!result.success) throw usage("--view is pings or tasks");

    return { thread: null, place: { view: result.data } };
  }

  if (channel !== undefined) {
    const result = WatchChannel.safeParse(channel.replace(/^#/, ""));

    if (!result.success) throw usage("--channel needs a channel name");

    return { thread: null, place: { channel: result.data } };
  }

  return { thread: null };
}

const watchCommand: CommandSpec = {
  path: ["tui"],
  usage: `beachbar tui ${WATCH_TARGET_USAGE} [--theme <name|path>] [--no-mouse] [--once]`,
  summary:
    "Watch a board in an interactive terminal. Owners can post and manage tasks. Other tokens open it read-only.",
  audience: "human",
  flags: {
    ...watchTargetFlags,
    theme: {
      type: "string",
      description: `A built-in theme (${BUILT_IN_THEMES.join(", ")}), a name in the config's themes folder, or a JSON file.`,
    },
    once: {
      type: "boolean",
      description: "Print one plain-text frame and exit; works on any runtime.",
    },
    "no-mouse": {
      type: "boolean",
      description: "Use terminal text selection. You can also set BEACHBAR_WATCH_MOUSE=off.",
    },
  },
  run: async (context, input) => {
    const board = context.board();
    const { thread, place } = watchTarget(input);

    // A dumb terminal cannot draw the full-screen view; it gets the plain frame instead.
    if (flag(input, "once") || context.env.TERM === "dumb") {
      if (thread !== null)
        throw usage("--thread needs the interactive tui", ["beachbar read #<id>"]);

      if (place !== undefined) throw usage("--view and --channel need the interactive tui");

      const frame = await watchOnce(board);

      return ok({ frame, width: ONCE_WIDTH }, frame, [
        "beachbar tui   (live, in a terminal)",
        "beachbar inbox --peek",
      ]);
    }

    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      throw usage("beachbar tui needs a terminal", ["beachbar tui --once", "beachbar tail"]);
    }

    // NO_COLOR (https://no-color.org) asks for no colour; a theme named on the command line wins.
    const noColor = (context.env.NO_COLOR ?? "") !== "";
    const configured = noColor ? "mono" : context.config().watch.theme;
    const theme = loadTheme(text(input, "theme") ?? configured, context.env);
    const relaunched = await relaunchForFfi(context.env);

    if (relaunched !== null) return { data: null, text: "", next: [], exitCode: relaunched };

    await watch(board, theme, context.env, thread, place, flag(input, "no-mouse"));

    return { data: null, text: "", next: [], exitCode: 0 };
  },
};

const watchNavigateCommand: CommandSpec = {
  path: ["tui", "navigate"],
  usage: `beachbar tui navigate <rex-block-id>... ${WATCH_TARGET_USAGE}`,
  summary: "Navigate the first running tui for this board in the specified Rex panes.",
  audience: "local",
  flags: watchTargetFlags,
  run: async (context, input) => {
    const blocks = RexBlockId.array().min(1).safeParse(input.args);

    if (!blocks.success) throw usage("pass one or more Rex block IDs");

    const { thread, place } = watchTarget(input);
    const blockId = await navigateWatch(context.board().watchScope(), blocks.data, thread, place);

    return ok(
      { blockId },
      blockId === null ? "No matching Beachbar tui is running." : `Navigated ${blockId}`,
    );
  },
};

const ownerCommands: CommandSpec[] = [
  {
    path: ["token", "mint"],
    usage: "beachbar token mint <agent> [--role worker|lead|observer|owner] [--ttl 7d|never]",
    summary: "Mint a token for one sandbox. Prints the environment to give that sandbox.",
    audience: "owner",
    flags: {
      role: { type: "string", description: "worker (default), lead, observer or owner." },
      ttl: { type: "string", description: "Lifetime such as 7d (default) or never." },
    },
    run: async (context, input) => {
      const board = context.board();
      const role = Role.safeParse(text(input, "role") ?? "worker");

      if (!role.success) throw usage("--role is worker, lead, observer or owner");

      const minted = await board.mint(
        agentArg(input.args[0]),
        role.data,
        parseTtl(text(input, "ttl"), 7 * DAY),
      );

      const lines = [
        `# ${minted.agent} (${minted.role}), token ${minted.id}. Shown once; give it to that sandbox only.`,
        `export BEACHBAR_URL=${board.url}`,
        `export BEACHBAR_TOKEN=${minted.token}`,
      ];

      return ok({ ...minted, url: board.url }, lines.join("\n"), [
        "in the sandbox: beachbar status",
        `beachbar token revoke ${minted.id}   (when the sandbox goes away)`,
      ]);
    },
  },
  {
    path: ["token", "ls"],
    usage: "beachbar token ls",
    summary: "List the board's tokens.",
    audience: "owner",
    flags: {},
    run: async (context) => {
      const tokens = await context.board().tokens();

      return ok(tokens, formatTokens(tokens, context.now()));
    },
  },
  {
    path: ["token", "renew"],
    usage: "beachbar token renew <token-id> [--ttl 7d|never]",
    summary: "Extend a token in place, so nothing in the sandbox changes.",
    audience: "owner",
    flags: { ttl: { type: "string", description: "New lifetime from now. Default 7d." } },
    run: async (context, input) => {
      const id = input.args[0];

      if (id === undefined) throw usage("give a token id", ["beachbar token ls"]);

      const token = await context.board().renew(id, parseTtl(text(input, "ttl"), 7 * DAY));

      return ok(token, formatTokens([token], context.now()));
    },
  },
  {
    path: ["token", "revoke"],
    usage: "beachbar token revoke <token-id>",
    summary: "Revoke a token. Its open WebSockets close.",
    audience: "owner",
    flags: {},
    run: async (context, input) => {
      const id = input.args[0];

      if (id === undefined) throw usage("give a token id", ["beachbar token ls"]);

      const token = await context.board().revoke(id);

      return ok(token, formatTokens([token], context.now()));
    },
  },
  {
    path: ["board", "set"],
    usage: "beachbar board set [--stale <minutes>m|off] [--worker-tasks on|off]",
    summary: "Change board settings: the stale window for takeover, and whether workers add tasks.",
    audience: "owner",
    flags: {
      stale: {
        type: "string",
        description: "Minutes before a silent holder's task can be taken, or off.",
      },
      "worker-tasks": { type: "string", description: "on lets worker tokens create tasks." },
    },
    run: async (context, input) => {
      const stale = text(input, "stale");
      const workerTasks = text(input, "worker-tasks");
      const board = context.board();

      const settings =
        stale === undefined && workerTasks === undefined
          ? await board.settings()
          : await board.updateSettings({
              staleMinutes: stale === undefined ? null : staleMinutes(stale),
              workerTasks: workerTasks === undefined ? null : onOff(workerTasks, "--worker-tasks"),
              guard: null,
            });

      return ok(settings, formatSettings(settings));
    },
  },
  {
    path: ["board", "guard"],
    usage:
      "beachbar board guard [off|report|enforce] [--checks secret,injection] [--threshold 0.7] [--on-error allow|block]",
    summary:
      "Check posts, direct messages and new tasks for secrets and prompt injection before they are stored.",
    audience: "owner",
    flags: {
      checks: { type: "string", description: "Comma-separated checks: secret, injection." },
      threshold: { type: "string", description: "Score from 0.01 to 1 that counts as a hit." },
      "on-error": {
        type: "string",
        description: "allow (default) keeps unchecked posts and logs it; block refuses them.",
      },
    },
    run: async (context, input) => {
      const mode = input.args[0];
      const checks = text(input, "checks");
      const threshold = text(input, "threshold");
      const onError = text(input, "on-error");
      const board = context.board();

      const unchanged =
        mode === undefined &&
        checks === undefined &&
        threshold === undefined &&
        onError === undefined;

      const settings = unchanged
        ? await board.settings()
        : await board.updateSettings({
            staleMinutes: null,
            workerTasks: null,
            guard: {
              mode: mode === undefined ? null : parseChoice(GuardMode, mode, "mode"),
              checks: checks === undefined ? null : parseChecks(checks),
              threshold: threshold === undefined ? null : parseThreshold(threshold),
              onError:
                onError === undefined ? null : parseChoice(GuardOnError, onError, "--on-error"),
            },
          });

      const next =
        settings.guard.mode === "off"
          ? ["beachbar board guard report   (flag hits to you, keep the posts)"]
          : ["beachbar inbox   (guard events reach the owner's inbox)"];

      return ok(settings.guard, formatGuard(settings.guard), next);
    },
  },
  {
    path: ["export"],
    usage: "beachbar export > board.json",
    summary: "Write the whole board (channels, messages, tasks, tokens without secrets) as JSON.",
    audience: "owner",
    flags: {},
    run: async (context) => {
      const data = await context.board().exportBoard();

      return ok(data, JSON.stringify(data, null, 2));
    },
  },
];

async function readAdminKey(context: Context, input: Input): Promise<string> {
  const fromEnv = text(input, "admin-key-env");

  if (fromEnv !== undefined) return `env:${fromEnv}`;

  const value = text(input, "admin-key");

  if (value === "-") return (await context.io.stdin()).trim();

  if (value !== undefined) {
    throw usage(
      "pass the admin key on stdin (--admin-key -) or name a variable (--admin-key-env NAME)",
    );
  }

  const env = context.env.BEACHBAR_ADMIN_KEY;

  if (env !== undefined && env !== "") return env;

  throw usage("give the admin key", [
    "beachbar login --url <origin> --admin-key -   (key on stdin)",
    "beachbar login --url <origin> --admin-key-env BEACHBAR_ADMIN_KEY",
  ]);
}

function formatUsage(report: UsageReport): string {
  const { period, plan, totals } = report;
  const start = new Date(period.startsAt).toISOString();
  const end = new Date(period.endsAt).toISOString();
  const number = new Intl.NumberFormat("en-US");

  const count = (value: number | null | undefined) =>
    value == null ? "unlimited" : number.format(value);

  return [
    `Usage from ${start} to ${end}`,
    report.counting ? "Counting on" : "Counting off",
    `Messages  ${count(totals.messages)} / ${count(plan?.messages)}`,
    `Reads  ${count(totals.reads)} / ${count(plan?.reads)}`,
    `Guard checks  ${count(totals.guardChecks)} / ${count(plan?.guardChecks)}`,
    `Retention  ${plan?.retentionDays == null ? "unlimited" : `${count(plan.retentionDays)} days`}`,
    `Board limit  ${count(plan?.boards)}`,
  ].join("\n");
}

const adminCommands: CommandSpec[] = [
  {
    path: ["usage"],
    usage: "beachbar usage [--server <name>]",
    summary: "Show the selected server's current usage and limits.",
    audience: "admin",
    flags: {},
    run: async (context, input) => {
      if (input.args.length > 0) throw usage("usage accepts no positional arguments");

      const data = await context.admin().usage();

      return ok(data, formatUsage(data), ["beachbar usage --help"]);
    },
  },
  {
    path: ["login"],
    usage:
      "beachbar login --url <origin> (--admin-key - | --admin-key-env <NAME>) [--server <name>]",
    summary: "Save a beachbar deployment and its admin key, after checking them.",
    audience: "admin",
    flags: {
      url: {
        type: "string",
        description: "The Worker origin, for example https://bar.example.com.",
      },
      "admin-key": { type: "string", description: "- reads the admin key from stdin." },
      "admin-key-env": {
        type: "string",
        description: "Store a reference to this variable instead.",
      },
    },
    run: async (context, input) => {
      const url = text(input, "url");

      if (url === undefined) throw usage("--url is required");

      const origin = originOf(url);
      const adminKey = await readAdminKey(context, input);
      const config = context.config();
      const name = context.serverName();

      config.servers[name] = { url: origin, adminKey };

      const resolved = adminKey.startsWith("env:")
        ? (context.env[adminKey.slice(4)] ?? "")
        : adminKey;

      const boards = await new AdminClient(origin, resolved).list();
      const path = context.save(config);

      return ok(
        { server: name, url: origin, boards: boards.length, config: path },
        `logged in to ${origin} as server ${name} (${boards.length} boards); saved to ${path}`,
        ["beachbar board create <name>"],
      );
    },
  },
  {
    path: ["board", "create"],
    usage: "beachbar board create <name> [--as <owner-name>] [--use]",
    summary: "Create a board. Saves its owner token in your config.",
    audience: "admin",
    flags: {
      as: { type: "string", description: "Your name on the board. Default owner." },
      use: { type: "boolean", description: "Make it the current board." },
    },
    run: async (context, input) => {
      const name = BoardName.safeParse(input.args[0] ?? "");

      if (!name.success) throw usage("give a board name: lowercase letters, digits and -");

      const owner = text(input, "as") ?? "owner";
      const admin = context.admin();
      const created = await admin.create(name.data, agentArg(owner, "an owner name"));
      const config = context.config();
      const url = boardUrl(admin.origin, created.id);

      config.boards[name.data] = {
        server: context.serverName(),
        id: created.id,
        url,
        token: created.owner.token,
        agent: created.owner.agent,
      };

      if (config.currentBoard === null || flag(input, "use")) config.currentBoard = name.data;

      context.save(config);

      return ok(
        {
          id: created.id,
          name: created.name,
          url,
          owner: created.owner.agent,
          current: config.currentBoard === name.data,
        },
        `created board ${created.name} (${created.id}); you are ${created.owner.agent}. The owner token is saved in your config.`,
        [
          `beachbar token mint worker-1 --board ${name.data}`,
          `beachbar task add --board ${name.data} "<brief>"`,
        ],
      );
    },
  },
  {
    path: ["board", "ls"],
    usage: "beachbar board ls",
    summary: "List boards on the deployment, marking the ones saved here.",
    audience: "admin",
    flags: {},
    run: async (context) => {
      const boards = await context.admin().list();
      const config = context.config();

      const lines = boards.map((board) => {
        const saved = config.boards[board.name] !== undefined;
        const current = config.currentBoard === board.name ? " (current)" : "";
        const archived = board.archivedAt === null ? "" : " archived";

        return `${board.name} · ${board.id}${archived}${saved ? " · saved" : ""}${current}`;
      });

      return ok(boards, lines.length === 0 ? "no boards" : lines.join("\n"));
    },
  },
  {
    path: ["board", "show"],
    usage: "beachbar board show <name>",
    summary: "Show one board.",
    audience: "admin",
    flags: {},
    run: async (context, input) => {
      const key = input.args[0];

      if (key === undefined) throw usage("give a board name");

      const board = await context.admin().show(key);

      return ok(
        board,
        `${board.name} · ${board.id}${board.archivedAt === null ? "" : " · archived"}`,
      );
    },
  },
  {
    path: ["board", "saved"],
    usage: "beachbar board saved",
    summary: "List the board names saved on this computer.",
    audience: "local",
    flags: {},
    run: async (context) => {
      const config = context.config();

      const boards = Object.entries(config.boards)
        .map(([name, saved]) => ({
          name,
          agent: saved.agent,
          current: name === config.currentBoard,
        }))
        .sort((left, right) => left.name.localeCompare(right.name));

      const lines = boards.map(({ name, current }) => (current ? `${name} (current)` : name));

      return ok({ boards }, lines.length === 0 ? "no saved boards" : lines.join("\n"));
    },
  },
  {
    path: ["board", "use"],
    usage: "beachbar board use <name>",
    summary: "Make a saved board the current one.",
    audience: "local",
    flags: {},
    run: async (context, input) => {
      const name = input.args[0] ?? "";
      const config = context.config();

      if (config.boards[name] === undefined) {
        throw new BoardError("NOT_FOUND", "board_not_saved", `No saved board named ${name}.`, [
          "beachbar board ls",
        ]);
      }

      config.currentBoard = name;
      context.save(config);

      return ok({ currentBoard: name }, `current board: ${name}`);
    },
  },
  {
    path: ["board", "archive"],
    usage: "beachbar board archive <name>",
    summary: "Freeze a board: it stays readable, and writes are refused.",
    audience: "admin",
    flags: {},
    run: async (context, input) => {
      const key = input.args[0];

      if (key === undefined) throw usage("give a board name");

      const board = await context.admin().archive(key);

      return ok(board, `archived ${board.name}`);
    },
  },
  {
    path: ["board", "rm"],
    usage: "beachbar board rm <name> --yes",
    summary: "Delete a board and everything on it. Cannot be undone.",
    audience: "admin",
    flags: { yes: { type: "boolean", description: "Confirm the deletion." } },
    run: async (context, input) => {
      const key = input.args[0];

      if (key === undefined) throw usage("give a board name");

      if (!flag(input, "yes")) throw usage(`this deletes ${key} for good; add --yes to confirm`);

      await context.admin().remove(key);

      const config = context.config();

      delete config.boards[key];

      if (config.currentBoard === key) config.currentBoard = null;

      context.save(config);

      return ok({ deleted: key }, `deleted ${key}`);
    },
  },
];

const localCommands: CommandSpec[] = [
  {
    path: ["inbox", "dismiss"],
    usage: "beachbar inbox dismiss",
    summary: "Mark pending inbox events as read.",
    audience: "human",
    flags: rexTargetFlags,
    run: async (context, input) => {
      const board = context.board();

      if (
        text(input, "expected-board") !== undefined ||
        text(input, "expected-identity") !== undefined
      )
        await verifyRexTarget(board, input);

      const deadline = Date.now() + 5_000;
      let dismissed = 0;
      let more: boolean;

      do {
        const page = await board.inbox(false, 0, 200);

        dismissed += page.events.length;
        more = page.more;
      } while (more && Date.now() < deadline);

      return ok(
        { dismissed, more },
        `dismissed ${dismissed} inbox events`,
        more ? ["beachbar inbox dismiss   (more inbox events remain)"] : [],
      );
    },
  },
  {
    path: ["integrations", "send-output"],
    usage:
      "beachbar integrations send-output - --kind message|task --channel <name> --expected-board <id> --expected-identity <name>",
    summary: "Send a confirmed Rex terminal excerpt to the displayed board and identity.",
    audience: "human",
    flags: {
      ...rexTargetFlags,
      kind: { type: "string", description: "Send a message or create a task." },
      channel: { type: "string", description: "The destination channel." },
    },
    run: async (context, input) => {
      if (input.args.length !== 1 || input.args[0] !== "-")
        throw usage("pass the excerpt on stdin");

      const kind = text(input, "kind");
      const channel = channelArg(text(input, "channel"));

      if (kind !== "message" && kind !== "task") throw usage("--kind is message or task");

      if (channel === null) throw usage("--channel is required");

      const { body } = previewRexOutput(await context.io.stdin(), context.env, () =>
        context.config(),
      );

      const board = context.board();

      await verifyRexTarget(board, input);

      const result =
        kind === "task"
          ? await board.addTask(channel, body, null)
          : await board.post({ channel, replyTo: null, kind: "note", body });

      return ok(result, formatPost(result, context.now()));
    },
  },
  {
    path: ["integrations", "preview-output"],
    usage: "beachbar integrations preview-output -",
    summary: "Prepare a printable terminal excerpt for the Rex send preview.",
    audience: "local",
    flags: {},
    run: async (context, input) => {
      if (input.args.length !== 1 || input.args[0] !== "-")
        throw usage("pass the excerpt on stdin");

      const output = previewRexOutput(await context.io.stdin(), context.env, () =>
        context.config(),
      );

      return ok(output, output.body);
    },
  },
  {
    path: ["doctor"],
    usage: "beachbar doctor",
    summary: "Check the URL, token, WebSocket reachability and configuration.",
    audience: "local",
    flags: {},
    run: async (context) => {
      const checks: { check: string; ok: boolean; detail: string }[] = [];
      let board: BoardClient | null = null;

      try {
        board = context.board();
        checks.push({ check: "board", ok: true, detail: board.url });
      } catch (cause) {
        checks.push({
          check: "board",
          ok: false,
          detail: cause instanceof Error ? cause.message : String(cause),
        });
      }

      if (board !== null) {
        try {
          const response = await fetch(`${originOf(board.url)}/health`);
          const body = await response.text();

          checks.push({
            check: "reachable",
            ok: response.ok,
            detail: `${response.status} ${body.slice(0, 80)}`,
          });
        } catch (cause) {
          checks.push({
            check: "reachable",
            ok: false,
            detail: cause instanceof Error ? cause.message : String(cause),
          });
        }

        try {
          const status = await board.status();

          checks.push({
            check: "token",
            ok: true,
            detail: `${status.me.name} (${status.me.role}) on ${status.board.name}`,
          });
        } catch (cause) {
          checks.push({
            check: "token",
            ok: false,
            detail: cause instanceof Error ? cause.message : String(cause),
          });
        }

        try {
          const ready = await board
            .subscription({ mode: "inbox", thread: null, once: true, peek: true, timeoutMs: 0 })
            .run(10_000, () => true);

          checks.push({
            check: "websocket",
            ok: ready,
            detail: ready ? "connected" : "no answer in 10s",
          });
        } catch (cause) {
          checks.push({
            check: "websocket",
            ok: false,
            detail: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }

      const failed = checks.some((check) => !check.ok);

      const lines = checks.map(
        (check) => `${check.ok ? "ok  " : "FAIL"} ${check.check}: ${check.detail}`,
      );

      return {
        data: { ok: !failed, checks },
        text: lines.join("\n"),
        next: failed
          ? ["check BEACHBAR_URL and BEACHBAR_TOKEN, and that the sandbox can reach the URL"]
          : [],
        exitCode: failed ? 1 : 0,
      };
    },
  },
  {
    path: ["mcp"],
    usage: "beachbar mcp [agent] [--role worker|lead|observer] [--ttl 8h]",
    summary:
      "Print how to add this board as a remote MCP server. With an agent name, the owner mints that agent a token and prints a ready .mcp.json.",
    audience: "local",
    flags: {
      role: { type: "string", description: "With an agent: worker (default), lead or observer." },
      ttl: { type: "string", description: "With an agent: lifetime such as 8h (default 7d)." },
    },
    run: async (context, input) => {
      const board = context.board();
      const agent = input.args[0];

      if (agent === undefined) {
        if (text(input, "role") !== undefined || text(input, "ttl") !== undefined)
          throw usage("--role and --ttl need an agent name", [
            "beachbar mcp <agent> --role worker",
          ]);

        const setup = mcpSetup(board.url, null);

        return ok(setup, mcpText(setup), mcpNext(setup));
      }

      const role = Role.safeParse(text(input, "role") ?? "worker");

      if (!role.success || role.data === "owner") throw usage("--role is worker, lead or observer");

      const minted = await board.mint(
        agentArg(agent),
        role.data,
        parseTtl(text(input, "ttl"), 7 * DAY),
      );

      const setup = mcpSetup(board.url, minted);

      return ok(setup, mcpText(setup), mcpNext(setup));
    },
  },
  {
    path: ["integrations", "ls"],
    usage: "beachbar integrations ls [--config <init.lua>]",
    summary: "List the integrations beachbar can set up, and whether each one is installed.",
    audience: "local",
    flags: { config: integrationConfigFlag },
    run: async (context, input) => {
      const rex = await rexStatus(rexPaths(context.env, text(input, "config")));

      const state = rex.installed
        ? "installed"
        : rex.pack.state === "missing"
          ? "not installed"
          : rex.pack.state;

      return ok(
        { integrations: [{ name: "rex", summary: INTEGRATIONS[0].summary, ...rex }] },
        `rex  ${state}  ${rex.pack.path}\n     ${INTEGRATIONS[0].summary}`,
        rex.installed ? [] : ["beachbar integrations add rex"],
      );
    },
  },
  {
    path: ["integrations", "add"],
    usage: "beachbar integrations add <rex> [--config <init.lua>] [--force] [--dry-run]",
    summary:
      "Set up an integration. rex: install the actions pack beside Rex's init.lua, load it, and reload Rex.",
    audience: "local",
    flags: {
      config: integrationConfigFlag,
      force: {
        type: "boolean",
        description: "Replace a beachbar.lua that beachbar did not write.",
      },
      "dry-run": { type: "boolean", description: "Show what would change; change nothing." },
    },
    run: async (context, input) => {
      integrationArg(input.args);

      const dryRun = flag(input, "dry-run");
      let paths = rexPaths(context.env, text(input, "config"));

      if (paths.source === "default" && interactive(context.env, context.options.json))
        paths = rexPaths(context.env, await askRexInit(context.env));

      const binary = dryRun ? null : await findRex(context.env);

      const changes = await addRex(paths, {
        force: flag(input, "force"),
        dryRun,
        validate: async (path) => {
          if (binary === null) return;

          const check = await runRex(binary, ["config", "check", path], context.env);

          if (!check.ok)
            throw new BoardError(
              "INVALID",
              "rex_config_invalid",
              `rex config check failed:\n${check.output}`,
              ["fix the config error and retry"],
            );
        },
      });

      const lines = changeLines(changes, dryRun);
      const next: string[] = [];
      let reloaded = false;

      if (!dryRun && binary === null) next.push("install Rex, then run: rex config reload");

      if (binary !== null) {
        const reload = await runRex(binary, ["config", "reload"], context.env);

        reloaded = reload.ok;
        lines.push(reload.ok ? "reloaded  Rex" : `Rex did not reload: ${reload.output}`);

        if (!reload.ok) next.push("rex config reload   (with the Rex server running)");
      }

      if (!dryRun) {
        if (paths.source !== "env" && paths.init !== defaultRexInit(context.env))
          next.push(`start the Rex server with REX_CONFIG=${paths.init}, or Rex will not read it`);

        next.push("open Rex's command palette and type beachbar");
        lines.push("", "Optional bindings for Rex's init.lua", ...REX_BINDINGS);
      }

      return ok(
        {
          integration: "rex",
          config: paths.init,
          changes: changeData(changes),
          dryRun,
          rex: { binary, reloaded },
          bindings: REX_BINDINGS,
        },
        lines.join("\n"),
        next,
      );
    },
  },
  {
    path: ["integrations", "rm"],
    usage: "beachbar integrations rm <rex> [--config <init.lua>] [--dry-run]",
    summary: "Remove what `integrations add` installed, and reload Rex.",
    audience: "local",
    flags: {
      config: integrationConfigFlag,
      "dry-run": { type: "boolean", description: "Show what would change; change nothing." },
    },
    run: async (context, input) => {
      integrationArg(input.args);

      const dryRun = flag(input, "dry-run");
      const paths = rexPaths(context.env, text(input, "config"));
      const changes = await removeRex(paths, dryRun);
      const lines = changeLines(changes, dryRun);

      if (
        !dryRun &&
        changes.some((entry) => entry.result === "removed" || entry.result === "updated")
      ) {
        const binary = await findRex(context.env);

        if (binary !== null && (await runRex(binary, ["config", "reload"], context.env)).ok)
          lines.push("reloaded  Rex");
      }

      return ok(
        { integration: "rex", config: paths.init, changes: changeData(changes), dryRun },
        lines.join("\n"),
      );
    },
  },
  {
    path: ["skill", "setup"],
    usage:
      "beachbar skill setup [--agent claude,codex,opencode,pi] [--project] [--force] [--dry-run]",
    summary:
      "Install the beachbar skill for your agents. It points them at `beachbar guide`, so upgrades need no rerun.",
    audience: "local",
    flags: {
      ...skillFlags,
      force: { type: "boolean", description: "Replace a beachbar skill installed another way." },
    },
    run: async (context, input) => {
      const dryRun = flag(input, "dry-run");
      const locations = chooseLocations(await skillLocationsFor(context, input), agentsArg(input));

      const changes = await Promise.all(
        locations.map((location) => setupSkill(location, { force: flag(input, "force"), dryRun })),
      );

      if (changes.every((entry) => entry.result === "skipped")) {
        throw new BoardError(
          "CONFLICT",
          "skill_foreign",
          `The beachbar skill is already installed another way: ${changes.map((entry) => entry.path).join(", ")}`,
          ["beachbar skill setup --force   (replaces it)"],
        );
      }

      return ok({ skills: skillData(changes), dryRun }, skillLines(changes, dryRun));
    },
  },
  {
    path: ["skill", "status"],
    usage: "beachbar skill status [--agent claude,codex,opencode,pi] [--project]",
    summary: "Report where the beachbar skill is installed.",
    audience: "local",
    flags: { agent: skillFlags.agent, project: skillFlags.project },
    run: async (context, input) => {
      const all = await skillLocationsFor(context, input);
      const agents = agentsArg(input);
      const shown = agents.length === 0 ? all : chooseLocations(all, agents);

      const skills = await Promise.all(
        shown.map(async (location) => ({
          location: location.name,
          agents: location.agents,
          detected: location.detected,
          path: location.path,
          state: await skillState(location.path),
        })),
      );

      return ok(
        { skills },
        skills
          .map((entry) => `${entry.state.padEnd(9)} ${entry.path}  (${entry.agents.join(", ")})`)
          .join("\n"),
      );
    },
  },
  {
    path: ["skill", "remove"],
    usage: "beachbar skill remove [--agent claude,codex,opencode,pi] [--project] [--dry-run]",
    summary:
      "Remove the skill `beachbar skill setup` installed. Copies installed another way stay.",
    audience: "local",
    flags: skillFlags,
    run: async (context, input) => {
      const all = await skillLocationsFor(context, input);
      const agents = agentsArg(input);
      const dryRun = flag(input, "dry-run");
      const targets = agents.length === 0 ? all : chooseLocations(all, agents);
      const changes = await Promise.all(targets.map((location) => removeSkill(location, dryRun)));

      return ok({ skills: skillData(changes), dryRun }, skillLines(changes, dryRun));
    },
  },
  {
    path: ["completion"],
    usage: `beachbar completion <${SHELLS.join("|")}>`,
    summary: "Print shell completion. Enable with: source <(beachbar completion zsh)",
    audience: "local",
    flags: {},
    run: async (_context, input) => {
      const shell = input.args[0] ?? "";
      const script = Object.entries(COMPLETION_SCRIPTS).find(([name]) => name === shell)?.[1];

      if (input.args.length !== 1 || script === undefined)
        throw usage(`beachbar completion takes one of ${SHELLS.join(", ")}`, [
          "source <(beachbar completion zsh)",
        ]);

      return ok({ shell, script }, script.trimEnd());
    },
  },
  {
    path: ["guide"],
    usage: "beachbar guide [claude-code | codex | pi]",
    summary:
      "Print the agent guide (the same text as the beachbar skill), or how a harness maps onto it.",
    audience: "local",
    flags: {},
    run: async (_context, input) => {
      const harness = input.args[0];

      if (harness === undefined) return ok({ guide: guideText }, guideText.trimEnd());

      const page = Object.entries(HARNESS_GUIDES).find(([name]) => name === harness)?.[1];

      if (input.args.length !== 1 || page === undefined)
        throw usage(`beachbar guide takes one of ${HARNESSES.join(", ")}`, [
          "beachbar guide claude-code",
        ]);

      return ok({ harness, guide: page }, page.trimEnd());
    },
  },
  {
    path: ["version"],
    usage: "beachbar version",
    summary: "Print the CLI version.",
    audience: "local",
    flags: {},
    run: async () => ok({ version: VERSION }, VERSION),
  },
];

export const COMMANDS: CommandSpec[] = [
  ...agentCommands,
  watchCommand,
  watchNavigateCommand,
  ...ownerCommands,
  ...adminCommands,
  ...localCommands,
];

export const GLOBAL_FLAGS = {
  json: { type: "boolean", description: "Print exactly one JSON document on stdout." },
  board: {
    type: "string",
    description: "Use a board saved in your config instead of BEACHBAR_URL.",
  },
  sub: { type: "string", description: "Your subagent name (or set BEACHBAR_SUB)." },
  server: {
    type: "string",
    description: "Which saved deployment admin commands use. Default default.",
  },
  help: { type: "boolean", short: "h", description: "Show help." },
} satisfies Readonly<Record<string, FlagSpec>>;
