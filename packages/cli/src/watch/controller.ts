import {
  type Agent,
  type BoardEvent,
  BoardError,
  type Channel,
  type Inbox,
  MAX_BODY_BYTES,
  type Message,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
} from "@beachside-internal/beachbar-protocol";

import type { BoardClient } from "../client";
import { canAddTask, canReply, taskActions } from "../task-actions";
import { TASK_LABELS, type Choice, type Form } from "./management";
import {
  AGENT_PAGE_SIZE,
  type AgentView,
  type ChannelView,
  INBOX_LIMIT,
  type Snapshot,
  TASK_LIMIT,
  type WatchState,
  addActivity,
  initialState,
  pingCount,
  pingLabel,
  rows,
  seedActivity,
  selectedIndex,
} from "./model";
import type { ProgramState } from "./program-status";
import { type SelectableRow, stackedGroups } from "./stacked";
import { type Frame, render } from "./view";

/** The reads the watch needs. `BoardClient` has them all. */
export interface WatchSource {
  status(): Promise<Status>;
  tasks(state: string, channel: string | null): Promise<Task[]>;
  agents(): Promise<Agent[]>;
  agentMessages(author: string, before: number | null, limit: number): Promise<Message[]>;
  channels(): Promise<Channel[]>;
  threads(channel: string | null, limit: number): Promise<ThreadSummary[]>;
  inbox(peek: boolean, waitSeconds: number, limit?: number): Promise<Inbox>;
  thread(id: number): Promise<Thread>;
}

/** What the terminal tab shows for the watch. */
export interface TabStatus {
  state: ProgramState;
  message: string;
  title: string;
  /** The board's id, so two watches in one Rex session keep separate records. */
  board?: string;
}

export type KeyResult = "redraw" | "quit" | "none";

type WatchWriter = Pick<BoardClient, "addTask" | "post" | "done" | "release" | "reopen">;

export interface ControllerOptions {
  writer?: WatchWriter;
  compact?: boolean;
  now?: () => number;
  /** How long live events gather before the board is read again. */
  debounceMs?: number;
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function refused(cause: unknown): boolean {
  return cause instanceof BoardError && cause.code === "UNAUTHORIZED";
}

function value<T>(result: PromiseSettledResult<T>, fallback: T): T {
  return result.status === "fulfilled" ? result.value : fallback;
}

type Location = Pick<
  WatchState,
  "screen" | "section" | "channel" | "agent" | "selected" | "selectedIndex" | "anchor" | "scroll"
>;

/**
 * The watch's state and behaviour, apart from the terminal: it loads the board, takes keys and
 * live events, and renders frames. It never advances the viewer's inbox, so watching from inside
 * a sandbox does not take mentions away from the agent there.
 */
export class WatchController {
  state: WatchState;

  /** Called after a load the controller started itself, such as one after live events. */
  onChange: () => void = () => {};

  private readonly trail: Location[] = [];

  private threadRequest = 0;

  private channelRequest = 0;

  private readonly writer: WatchWriter | undefined;

  private readonly now: () => number;

  private readonly debounceMs: number;

  /** The load in flight; a load asked for meanwhile runs once after it. */
  private loading: Promise<void> | null = null;

  private dirty = false;

  /** Live events arrived, so the activity list is real and is never seeded again. */
  private live = false;

  private seeded = false;

  private debounce: ReturnType<typeof setTimeout> | null = null;

  private pending: Promise<void> | null = null;

  constructor(
    private readonly source: WatchSource,
    options: ControllerOptions = {},
  ) {
    this.state = initialState(options.compact ?? false);
    this.writer = options.writer;
    this.now = options.now ?? Date.now;
    this.debounceMs = options.debounceMs ?? 300;
  }

  get signedOut(): boolean {
    return this.state.connection === "signed-out";
  }

  /** Reads the board. Only one read runs at a time; asking during one queues one more. */
  load(): Promise<void> {
    if (this.signedOut) return Promise.resolve();

    if (this.loading !== null) {
      this.dirty = true;

      return this.loading;
    }

    const run = async (): Promise<void> => {
      try {
        do {
          this.dirty = false;
          await this.read();
        } while (this.dirty && !this.signedOut);
      } finally {
        this.loading = null;
      }
    };

    this.loading = run();

    return this.loading;
  }

  private async read(): Promise<void> {
    const seed = !this.seeded && !this.live;

    const [status, open, taken, agents, channels, inbox, threads] = await Promise.allSettled([
      this.source.status(),
      this.source.tasks("open", null),
      this.source.tasks("taken", null),
      this.source.agents(),
      this.source.channels(),
      this.source.inbox(true, 0, INBOX_LIMIT),
      seed ? this.source.threads(null, 20) : Promise.resolve([]),
    ]);

    const results = [status, open, taken, agents, channels, inbox, threads];
    const failed = results.flatMap((result) => (result.status === "rejected" ? [result] : []));

    if (failed.some((result) => refused(result.reason))) {
      this.signOut(message(failed.find((result) => refused(result.reason))?.reason));

      return;
    }

    const previous = this.state.snapshot;

    if (status.status === "rejected") {
      this.state.error = message(status.reason);

      return;
    }

    const openTasks = value(open, previous?.tasks.filter((task) => task.state === "open") ?? []);
    const takenTasks = value(taken, previous?.tasks.filter((task) => task.state === "taken") ?? []);
    const pending = value(inbox, null);

    const snapshot: Snapshot = {
      status: status.value,
      tasks: [...openTasks, ...takenTasks],
      tasksCapped: openTasks.length >= TASK_LIMIT || takenTasks.length >= TASK_LIMIT,
      agents: value(agents, previous?.agents ?? []),
      channels: value(channels, previous?.channels ?? []),
      pending: pending?.events ?? previous?.pending ?? [],
      more: pending?.more ?? previous?.more ?? false,
    };

    this.state.snapshot = snapshot;
    this.state.error = failed[0] === undefined ? null : message(failed[0].reason);

    if (seed && threads.status === "fulfilled" && !this.live) {
      this.state.activity = seedActivity(threads.value);
      this.seeded = true;
    }

    if (threads.status === "fulfilled") {
      for (const { root, task } of threads.value) {
        if (!root.deleted) this.state.subjects.set(root.id, task?.brief ?? root.body);
      }
    }

    if (this.state.screen === "channel" && this.state.channel !== null) {
      await this.readChannel(this.state.channel);
    }

    const shown = this.state.thread;

    if (this.state.screen === "thread" && shown !== null) {
      const id = shown.root.id;
      const generation = this.threadRequest;

      try {
        const fresh = await this.source.thread(id);

        // The viewer may have left or opened another thread while this one loaded.
        if (
          this.threadRequest === generation &&
          this.state.screen === "thread" &&
          this.state.thread?.root.id === id
        ) {
          this.state.thread = fresh;
        }
      } catch (cause) {
        if (refused(cause)) this.signOut(message(cause));
        else if (this.threadRequest === generation && this.state.thread?.root.id === id) {
          this.state.error = message(cause);
        }
      }
    }
  }

  /** The token was refused: the watch stops reading and says how to recover. */
  signOut(reason: string): void {
    this.state.helpScroll = null;
    this.state.action = null;
    this.state.actionError = null;
    this.state.notice = null;
    this.state.connection = "signed-out";
    this.state.error = reason;
    this.stop();
  }

  /**
   * Live events from the board: they join the activity list at once, and the board is read again
   * after `debounceMs`, once for a burst. Resolves when that read is done.
   */
  events(events: BoardEvent[]): Promise<void> {
    this.live = true;
    this.state.activity = addActivity(this.state.activity, events);

    if (this.pending !== null) return this.pending;

    this.pending = new Promise<void>((resolve) => {
      this.debounce = setTimeout(() => {
        this.debounce = null;
        this.pending = null;
        void this.load().then(() => {
          this.onChange();
          resolve();
        });
      }, this.debounceMs);
    });

    return this.pending;
  }

  /** Clears the pending read; the watch calls this when it quits. */
  stop(): void {
    if (this.debounce !== null) clearTimeout(this.debounce);

    this.debounce = null;
  }

  connection(connection: WatchState["connection"]): void {
    if (!this.signedOut) this.state.connection = connection;
  }

  /** Handles one key by its name, as OpenTUI reports it (`up`, `return`, `escape`, `j`, ...). */
  async key(name: string, ctrl = false): Promise<KeyResult> {
    if (ctrl && name === "c") return "quit";

    if (this.state.actionBusy) return "none";

    if (name === "q" && this.state.action?.kind !== "input") return "quit";

    if (this.state.action !== null) return this.actionKey(name);

    if (this.state.notice !== null) {
      this.state.notice = null;
      this.onChange();
    }

    const screen = this.state.screen;
    const back = name === "escape" || name === "backspace";
    const up = name === "up" || name === "k";
    const down = name === "down" || name === "j";

    if (name === "?") {
      this.state.helpScroll = this.state.helpScroll === null ? 0 : null;

      return "redraw";
    }

    if (this.state.helpScroll !== null) {
      if (back) {
        this.state.helpScroll = null;

        return "redraw";
      }

      const step = up ? -1 : down ? 1 : name === "pageup" ? -10 : name === "pagedown" ? 10 : 0;

      if (step === 0) return "none";

      this.state.helpScroll = Math.max(0, this.state.helpScroll + step);

      return "redraw";
    }

    if (name === "f5" || (ctrl && name === "r")) {
      await this.load();

      if (this.state.agent !== null && !this.signedOut) {
        await this.readAgent(this.state.agent, null);
      }

      return "redraw";
    }

    const status = this.state.snapshot?.status;

    if (this.writer !== undefined && !this.signedOut && status !== undefined) {
      if (name === "m") return this.taskMenu();

      if ((name === "n" || name === "N") && canAddTask(status)) {
        return this.openForm({ action: "new", title: "New task in #general" });
      }

      if ((name === "r" || name === "R") && canReply(status)) {
        const id = this.selectedTarget();

        if (id !== undefined)
          return this.openForm({ action: "reply", id, title: `Reply to #${id}` });
      }
    }

    if (back) return this.back();

    if (name === "a" || name === "c") {
      const next = name === "a" ? "agents" : "channels";

      if (screen === next) return "none";

      this.navigate(null);
      this.visit(next);

      return "redraw";
    }

    if (
      screen === "thread" ||
      (this.state.compact && (screen === "agents" || screen === "channels"))
    ) {
      if (up) this.state.scroll = Math.max(0, this.state.scroll - 1);

      if (down) this.state.scroll += 1;

      if (name === "pageup") this.state.scroll = Math.max(0, this.state.scroll - 10);

      if (name === "pagedown") this.state.scroll += 10;

      return up || down || name === "pageup" || name === "pagedown" ? "redraw" : "none";
    }

    const selectable = this.selectableRows();
    const index = selectedIndex(this.state, selectable);

    const step = up ? -1 : down ? 1 : name === "pageup" ? -5 : name === "pagedown" ? 5 : 0;

    if (step !== 0 && selectable.length > 0) {
      const next = Math.max(0, Math.min(selectable.length - 1, index + step));

      this.select(selectable[next]?.key ?? null, next);

      return "redraw";
    }

    const row = selectable[index];

    if (row === undefined) return "none";

    if (row.ping && name === "x") {
      this.state.cleared.add(row.key);

      return "redraw";
    }

    if (name !== "return" && name !== "enter") return "none";

    if (row.more !== undefined) {
      this.visit("board");
      this.state.section = row.more;

      return "redraw";
    }

    if (row.agent !== undefined) {
      this.visit("agent");

      const agent: AgentView = {
        name: row.agent,
        messages: [],
        next: null,
        loading: false,
        error: null,
      };

      this.state.agent = agent;
      void this.readAgent(agent, null).then(() => this.onChange());

      return "redraw";
    }

    if (row.older !== undefined && this.state.agent !== null) {
      const agent = this.state.agent;
      const firstNew = agent.messages.length;

      await this.readAgent(agent, row.older);

      const next = agent.messages[firstNew];

      if (this.state.agent === agent && next !== undefined)
        this.select(`agent-message:${next.id}`, firstNew);

      return "redraw";
    }

    if (row.channel !== undefined) {
      this.visit("channel");

      const channel: ChannelView = { name: row.channel, threads: null, error: null };

      this.state.channel = channel;
      void this.readChannel(channel).then(() => this.onChange());

      return "redraw";
    }

    if (row.target !== undefined) return this.openThread(row.target);

    return "none";
  }

  private selectableRows(): SelectableRow[] {
    if (this.state.compact) {
      return rows(this.state, this.now()).map(({ key, target, ping }) => ({
        key,
        target: target ?? undefined,
        ping,
      }));
    }

    return stackedGroups(this.state, this.now()).flatMap((group) => group.rows);
  }

  private async readAgent(agent: AgentView, before: number | null): Promise<void> {
    if (agent.loading) return;

    agent.loading = true;

    try {
      this.onChange();

      const messages = await this.source.agentMessages(agent.name, before, AGENT_PAGE_SIZE + 1);
      const page = messages.slice(0, AGENT_PAGE_SIZE);

      agent.messages = before === null ? page : [...agent.messages, ...page];
      agent.next = messages.length > AGENT_PAGE_SIZE ? (page.at(-1)?.id ?? null) : null;
      agent.error = null;
    } catch (cause) {
      if (refused(cause)) this.signOut(message(cause));
      else agent.error = message(cause);
    } finally {
      agent.loading = false;
    }
  }

  private async readChannel(channel: ChannelView): Promise<void> {
    const request = ++this.channelRequest;
    const current = () => this.channelRequest === request && this.state.channel === channel;

    try {
      const threads = await this.source.threads(channel.name, 100);

      if (!current()) return;

      channel.threads = threads;
      channel.error = null;
    } catch (cause) {
      if (refused(cause)) this.signOut(message(cause));
      else if (current()) channel.error = message(cause);
    }
  }

  private selectedRow(): SelectableRow | undefined {
    const list = this.selectableRows();

    return list[selectedIndex(this.state, list)];
  }

  private selectedTarget(): number | undefined {
    const { screen, thread } = this.state;

    if (screen === "thread") return thread?.root.id;

    if (screen !== "board" && screen !== "channel" && screen !== "agent") return undefined;

    return this.selectedRow()?.target;
  }

  private taskManagement(): { title: string; choices: Choice[] } | null {
    const snapshot = this.state.snapshot;
    const id = this.selectedTarget();

    if (snapshot === null || id === undefined) return null;

    const task =
      this.state.screen === "thread"
        ? this.state.thread?.task
        : (snapshot.tasks.find((entry) => entry.id === id) ??
          this.state.channel?.threads?.find((entry) => entry.root.id === id)?.task);

    if (task === null || task === undefined) return null;

    const choices = taskActions(task, snapshot.status).flatMap((action) =>
      action === "take" || action === "reply" ? [] : [{ action, id, label: TASK_LABELS[action] }],
    );

    if (choices.length === 0) return null;

    return { title: `#${id} · ${task.brief}`, choices };
  }

  private taskMenu(): KeyResult {
    const menu = this.taskManagement();

    if (menu === null) return "none";

    this.state.actionError = null;
    this.state.action = { kind: "menu", ...menu, index: 0 };

    return "redraw";
  }

  private async actionKey(name: string): Promise<KeyResult> {
    const panel = this.state.action;

    if (panel === null) return "none";

    if (name === "escape") {
      this.state.action = null;
      this.state.actionError = null;

      return "redraw";
    }

    if (panel.kind !== "menu") return "none";

    if (name === "return" || name === "enter") {
      const choice = panel.choices[panel.index];

      return choice === undefined ? "none" : this.choose(choice);
    }

    const step = name === "up" || name === "k" ? -1 : name === "down" || name === "j" ? 1 : 0;

    if (step === 0) return "none";

    panel.index = Math.max(0, Math.min(panel.choices.length - 1, panel.index + step));

    return "redraw";
  }

  private openForm(form: Form): KeyResult {
    this.state.actionError = null;
    this.state.action = { kind: "input", form };

    return "redraw";
  }

  private choose({ action, id }: Choice): KeyResult | Promise<KeyResult> {
    if (action === "done" || action === "release") {
      const label = action === "done" ? "Result" : "Handoff note";

      return this.openForm({ action, id, title: `${label} for #${id}` });
    }

    const writer = this.writer;

    if (writer === undefined) return "none";

    return this.writeAction(async () => {
      await writer.reopen(id);

      return `Task #${id} reopened`;
    });
  }

  submit(text: string): Promise<KeyResult> {
    const panel = this.state.action;
    const writer = this.writer;

    if (panel?.kind !== "input" || writer === undefined || this.state.actionBusy) {
      return Promise.resolve("none");
    }

    const body = text.trim();

    if (body === "") {
      this.state.actionError = "Enter some text to continue";

      return Promise.resolve("redraw");
    }

    const { form } = panel;

    if (form.action === "new" || form.action === "reply") {
      const bytesOver = new TextEncoder().encode(body).length - MAX_BODY_BYTES;

      if (bytesOver > 0) {
        this.state.actionError = `Text is ${bytesOver} UTF-8 bytes over the ${MAX_BODY_BYTES}-byte limit.`;

        return Promise.resolve("redraw");
      }
    }

    return this.writeAction(async () => {
      switch (form.action) {
        case "new": {
          const result = await writer.addTask(null, body, null);

          return `Task #${result.message.id} added`;
        }

        case "reply":
          await writer.post({ replyTo: form.id, channel: null, kind: "note", body });

          return `Replied to #${form.id}`;
        case "done":
          await writer.done(form.id, body);

          return `Task #${form.id} marked done`;
        case "release":
          await writer.release(form.id, body);

          return `Task #${form.id} released`;
      }
    });
  }

  private writeAction(write: () => Promise<string>): Promise<KeyResult> {
    return this.withAction(async () => {
      this.state.notice = await write();
      this.state.action = null;
      await this.load();
    });
  }

  private async withAction(action: () => Promise<void>): Promise<KeyResult> {
    this.state.actionBusy = true;
    this.state.actionError = null;

    try {
      this.onChange();
      await action();
    } catch (cause) {
      if (refused(cause)) this.signOut(message(cause));
      else this.state.actionError = message(cause);
    } finally {
      this.state.actionBusy = false;
    }

    return "redraw";
  }

  private select(key: string | null, index: number): void {
    this.state.selected = key;
    this.state.selectedIndex = Math.max(0, index);
  }

  private visit(screen: WatchState["screen"]): void {
    const { section, channel, agent, selected, selectedIndex, anchor, scroll } = this.state;

    this.trail.push({
      screen: this.state.screen,
      section,
      channel,
      agent,
      selected,
      selectedIndex,
      anchor,
      scroll,
    });
    this.state.screen = screen;
    this.state.section = null;
    this.state.channel = null;
    this.state.agent = null;
    this.state.selected = null;
    this.state.selectedIndex = 0;
    this.state.anchor = null;
    this.state.scroll = 0;
  }

  private back(): KeyResult {
    const previous = this.trail.pop();

    if (previous === undefined) return "none";

    Object.assign(this.state, previous, { thread: null, opening: null });

    return "redraw";
  }

  /** Navigate directly, independently of the highlighted board row. */
  navigate(thread: number | null): KeyResult {
    if (this.state.actionBusy || this.signedOut) return "none";

    const overlay = this.state.helpScroll !== null || this.state.action !== null;

    this.state.helpScroll = null;
    this.state.action = null;
    this.state.actionError = null;

    if (thread !== null) {
      if (this.state.thread?.root.id === thread || this.state.opening === thread) {
        return overlay ? "redraw" : "none";
      }

      return this.openThread(thread);
    }

    const board = this.trail[0];

    if (board === undefined) return overlay ? "redraw" : "none";

    this.trail.length = 0;
    Object.assign(this.state, board, { thread: null, opening: null });

    return "redraw";
  }

  /** Shows the thread screen at once, loading, and fills it in when the thread arrives. */
  openThread(id: number): KeyResult {
    const request = ++this.threadRequest;

    if (this.state.screen !== "thread") this.visit("thread");
    this.state.thread = null;
    this.state.opening = id;
    this.state.scroll = 0;

    void this.source.thread(id).then(
      (thread) => {
        if (
          this.threadRequest !== request ||
          this.state.screen !== "thread" ||
          this.state.opening !== id
        )
          return;

        this.state.thread = thread;
        this.state.opening = null;
        this.onChange();
      },
      (cause: unknown) => {
        if (
          this.threadRequest !== request ||
          this.state.screen !== "thread" ||
          this.state.opening !== id
        )
          return;

        this.state.opening = null;

        if (refused(cause)) {
          this.signOut(message(cause));
        } else {
          this.back();
          this.state.error = message(cause);
        }

        this.onChange();
      },
    );

    return "redraw";
  }

  /** Resolves once a thread being opened has arrived or failed; for tests. */
  async opened(): Promise<void> {
    for (let attempt = 0; attempt < 100 && this.state.opening !== null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  frame(width: number, height: number): Frame {
    this.state.previewLimit = Math.max(1, Math.floor((height - 7) / 8));

    const status = this.state.snapshot?.status;
    const writable = this.writer !== undefined && status !== undefined && !this.signedOut;

    const frame = render(this.state, this.now(), width, height, {
      dismiss: this.state.screen === "board" && this.selectedRow()?.ping !== undefined,
      reply: writable && canReply(status) && this.selectedTarget() !== undefined,
      add: writable && canAddTask(status),
      manage: writable && this.taskManagement() !== null,
    });

    if (this.state.action !== null) return frame;

    if (this.state.helpScroll !== null) {
      this.state.helpScroll = frame.scroll;

      return frame;
    }

    this.state.scroll = frame.scroll;

    if (
      this.state.screen === "board" ||
      this.state.screen === "channels" ||
      this.state.screen === "channel" ||
      this.state.screen === "agents" ||
      this.state.screen === "agent"
    ) {
      const selection = frame.selection;

      this.state.anchor = selection === null ? null : { key: selection.key, line: selection.line };

      if (selection !== null) this.select(selection.key, selection.index);
    }

    return frame;
  }

  /** What the tab should say: blocked while pings wait, idle otherwise. */
  tabStatus(): TabStatus {
    const snapshot = this.state.snapshot;
    const name = snapshot?.status.board.name;
    const title = name === undefined ? "Beachbar Watch" : `Beachbar · ${name}`;
    const board = snapshot?.status.board.id;

    if (this.signedOut) {
      return {
        state: "error",
        message: "beachbar: token refused, renew it and restart",
        title,
        board,
      };
    }

    if (snapshot === null) {
      return this.state.error === null
        ? { state: "working", message: "connecting to the board", title }
        : { state: "error", message: this.state.error, title };
    }

    if (this.state.connection === "reconnecting") {
      return { state: "error", message: `${name}: reconnecting`, title, board };
    }

    const count = pingCount(this.state, this.now());

    if (count > 0 || snapshot.more) {
      const plural = count === 1 && !snapshot.more ? "" : "s";

      return {
        state: "blocked",
        message: `${name}: ${pingLabel(snapshot, count)} ping${plural}`,
        title,
        board,
      };
    }

    return {
      title,
      board,
      state: "idle",
      message: `${name}: ${snapshot.status.openTasks} open task${snapshot.status.openTasks === 1 ? "" : "s"}`,
    };
  }
}
