import {
  type Agent,
  type BoardEvent,
  BoardError,
  type Channel,
  ChannelName,
  type Inbox,
  MAX_BODY_BYTES,
  type Message,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
  channelLabel,
  directChannel,
  isDirectChannel,
} from "@beachside-internal/beachbar-protocol";

import type { BoardClient } from "../client";
import { safeText } from "./cells";
import { author, plainSummary } from "./content-format";
import type { WatchPlace } from "./control";
import { layoutFor, type WatchLayout } from "./layout";
import {
  TASK_LABELS,
  type Choice,
  type Form,
  type OwnerAction,
  assignableAgents,
  deletableMessage,
  draftKey,
  ownerActions,
  writable,
} from "./management";
import {
  AGENT_RECENT_LIMIT,
  type AgentView,
  type ChannelView,
  type Focus,
  INBOX_LIMIT,
  type Jump,
  type JumpResult,
  type Snapshot,
  TASK_FILTERS,
  TASK_LIMIT,
  type WatchState,
  activeSidebarKey,
  addActivity,
  agentRecipient,
  agentRows,
  directRecipient,
  initialState,
  needsYou,
  pendingFeedTargets,
  pingCount,
  pingLabel,
  pings,
  rows,
  seedActivity,
  selectedIndex,
  sidebarRows,
  staleByTime,
  taskRows,
} from "./model";
import type { ProgramState } from "./program-status";
import { type SelectableRow, stackedGroups } from "./stacked";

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
  search(words: string, limit: number): Promise<Message[]>;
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

export type WatchIntent =
  | { kind: "pane-focus"; pane: Focus }
  | { kind: "item-click"; pane: Focus; key: string; open?: boolean }
  | { kind: "pane-scroll"; pane: Focus; visible: readonly string[]; scroll: number }
  | { kind: "overlay-dismiss" }
  | { kind: "overlay-item"; key: string }
  | { kind: "jump-open"; key: string }
  | { kind: "jump-scroll"; key: string }
  | { kind: "help-scroll"; top: number }
  | { kind: "shortcut"; key: string; pane?: Focus; item?: string; ctrl?: boolean; shift?: boolean };

export type WatchWriter = Pick<
  BoardClient,
  | "addTask"
  | "post"
  | "dm"
  | "take"
  | "done"
  | "release"
  | "reopen"
  | "assign"
  | "deleteMessage"
  | "createChannel"
>;

export interface ControllerOptions {
  writer?: WatchWriter;
  compact?: boolean;
  now?: () => number;
  /** How long live events gather before the board is read again. */
  debounceMs?: number;
}

export interface WatchViewport {
  scroll?: number;
  channelScroll?: number;
  helpScroll?: number;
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

function taskTransition(task: Task): number {
  return Math.max(task.takenAt ?? 0, task.settledAt ?? 0);
}

/** A task may change state between the independent, capped reads. */
function loadedTasks(
  reads: readonly [Task["state"], PromiseSettledResult<Task[]> | null][],
  previous: Snapshot | null,
): Pick<Snapshot, "tasks" | "tasksCapped"> {
  const byId = new Map<number, { task: Task; fresh: boolean }>();
  let tasksCapped = false;

  for (const [state, read] of reads) {
    const fresh = read?.status === "fulfilled";

    const matches = (fresh ? read.value : (previous?.tasks ?? [])).filter(
      (task) => task.state === state,
    );

    tasksCapped ||= matches.length >= TASK_LIMIT;

    for (const task of matches) {
      const current = byId.get(task.id);

      const keep =
        current !== undefined &&
        (current.fresh === fresh
          ? taskTransition(current.task) > taskTransition(task)
          : current.fresh);

      if (!keep) byId.set(task.id, { task, fresh });
    }
  }

  return { tasks: Array.from(byId.values(), ({ task }) => task), tasksCapped };
}

type Location = Pick<
  WatchState,
  "screen" | "section" | "channel" | "agent" | "selected" | "selectedIndex" | "scroll" | "focus"
>;

const GENERAL = "general";

const CHANNEL_THREAD_LIMIT = 50;

const JUMP_DEBOUNCE_MS = 250;

interface RecentJump {
  entry: JumpResult;
  channel: string | null;
}

function jumpNeedsYou(task: Task, snapshot: Snapshot, now: number): boolean {
  return (task.state === "open" && task.assignee === null) || needsYou(task, snapshot, now);
}

function stepFor(name: string, page: number): number {
  if (name === "up" || name === "k") return -1;

  if (name === "down" || name === "j") return 1;

  if (name === "pageup") return -page;

  return name === "pagedown" ? page : 0;
}

function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(length - 1, index));
}

/**
 * The watch's state and behaviour, apart from the terminal: it loads the board, takes keys and
 * live events, and renders frames. It never advances the viewer's inbox, so watching from inside
 * a sandbox does not take mentions away from the agent there.
 */
export class WatchController {
  state: WatchState;

  /** Called after a load the controller started itself, such as one after live events. */
  onChange: () => void = () => {};

  readonly now: () => number;

  private readonly trail: Location[] = [];

  private threadRequest = 0;

  private channelRequest = 0;

  private layout: WatchLayout = "narrow";

  private readonly channels = new Map<string, ChannelView>();

  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  private searchRequest = 0;

  private recent: RecentJump[] = [];

  private pointerItem: { pane: Focus; key: string } | null = null;

  private readonly writer: WatchWriter | undefined;

  private readonly debounceMs: number;

  private completedDirty = false;

  private completedRequest: Promise<void> | null = null;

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

  private ensureCompleted(): Promise<void> | null {
    if (this.state.compact || this.state.doneStatus === "ready" || this.signedOut) return null;

    if (this.completedRequest !== null) return this.completedRequest;

    this.completedDirty = true;
    this.state.doneStatus = "loading";
    this.completedRequest = this.load().finally(() => {
      this.completedRequest = null;
      this.onChange();
    });

    return this.completedRequest;
  }

  private async read(): Promise<void> {
    const seed = !this.seeded && !this.live;
    const refreshDone = !this.state.compact && this.completedDirty;
    this.completedDirty = false;

    const [status, open, taken, done, agents, channels, inbox, threads] = await Promise.allSettled([
      this.source.status(),
      this.source.tasks("open", null),
      this.source.tasks("taken", null),
      refreshDone ? this.source.tasks("done", null) : Promise.resolve([]),
      this.source.agents(),
      this.source.channels(),
      this.source.inbox(true, 0, INBOX_LIMIT),
      seed ? this.source.threads(null, 20) : Promise.resolve([]),
    ]);

    if (this.signedOut) return;

    const results = [status, open, taken, done, agents, channels, inbox, threads];
    const failed = results.flatMap((result) => (result.status === "rejected" ? [result] : []));

    if (failed.some((result) => refused(result.reason))) {
      this.signOut(message(failed.find((result) => refused(result.reason))?.reason));

      return;
    }

    const previous = this.state.snapshot;

    if (status.status === "rejected") {
      this.state.error = message(status.reason);

      if (refreshDone && this.state.doneStatus !== "ready") this.state.doneStatus = "error";

      return;
    }

    const pending = value(inbox, null);

    const snapshot: Snapshot = {
      status: status.value,
      ...loadedTasks(
        [
          ["open", open],
          ["taken", taken],
          ["done", refreshDone ? done : null],
        ],
        previous,
      ),
      agents: value(agents, previous?.agents ?? []),
      channels: value(channels, previous?.channels ?? []),
      pending: pending?.events ?? previous?.pending ?? [],
      more: pending?.more ?? previous?.more ?? false,
    };

    this.state.snapshot = snapshot;
    this.state.error = failed[0] === undefined ? null : message(failed[0].reason);

    if (refreshDone && done.status === "fulfilled") {
      this.state.doneStatus = "ready";
      this.refreshJumpTasks();
    } else if (refreshDone && this.state.doneStatus !== "ready") {
      this.state.doneStatus = "error";
    }

    if (!writable(snapshot.status)) {
      this.state.action = null;
      this.state.confirmation = null;
      this.state.assign = null;
    }

    if (seed && threads.status === "fulfilled" && !this.live) {
      this.state.activity = seedActivity(threads.value);
      this.seeded = true;
    }

    if (threads.status === "fulfilled") {
      for (const { root, task } of threads.value) {
        if (!root.deleted) this.state.subjects.set(root.id, task?.brief ?? root.body);
      }
    }

    if (!this.state.compact && this.state.channel === null && this.state.screen === "channel") {
      this.state.channel = this.channel(GENERAL);
      this.rememberJump({ kind: "channel", name: GENERAL }, channelLabel(GENERAL), GENERAL);
    }

    const channel = this.state.channel;
    const id = this.state.threadId;
    this.reconcileSelection();

    await Promise.all([
      channel === null ? undefined : this.readChannel(channel),
      id === null || this.state.opening !== null
        ? undefined
        : this.readThread(id, this.threadRequest),
    ]);
  }

  /** The token was refused: the watch stops reading and says how to recover. */
  signOut(reason: string): void {
    this.state.helpScroll = null;
    this.state.action = null;
    this.state.actionError = null;
    this.state.notice = null;
    this.state.confirmation = null;
    this.state.assign = null;
    this.closeJump();
    this.state.connection = "signed-out";
    this.state.error = reason;
    this.stop();
  }

  /**
   * Live events join activity at once. Changes from a burst trigger one board read after
   * `debounceMs`. Refused takes only update activity.
   */
  events(events: BoardEvent[]): Promise<void> {
    if (this.signedOut || events.length === 0) return Promise.resolve();

    this.live = true;
    this.state.activity = addActivity(this.state.activity, events, this.state.compact);

    const changed = events.filter(({ type }) => type !== "task.take_refused");

    if (changed.length === 0) {
      this.onChange();

      return this.pending ?? Promise.resolve();
    }

    if (this.state.doneStatus !== "idle" && changed.some(({ type }) => type.startsWith("task."))) {
      this.completedDirty = true;
    }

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
    this.cancelSearch();
  }

  connection(connection: WatchState["connection"]): void {
    if (!this.signedOut) this.state.connection = connection;
  }

  dispatch(intent: WatchIntent): KeyResult | Promise<KeyResult> {
    if (this.signedOut || this.state.actionBusy) return "none";

    if (intent.kind !== "item-click") this.pointerItem = null;

    switch (intent.kind) {
      case "pane-focus":
        if (this.pointerBlocked() || !this.paneAvailable(intent.pane)) return "none";

        if (intent.pane === "sidebar" && this.activeFocus() !== "sidebar") {
          this.selectCurrentSidebarPlace();
        }

        this.state.focus = intent.pane;

        return "redraw";
      case "item-click":
        return this.clickItem(intent.pane, intent.key, intent.open ?? false);
      case "pane-scroll":
        return this.scrollPane(intent.pane, intent.visible, intent.scroll);
      case "shortcut":
        return this.clickShortcut(intent);
      case "jump-open":
      case "jump-scroll":
        return this.selectJump(intent.key, intent.kind === "jump-open");
      case "overlay-item":
        return this.clickOverlayItem(intent.key);
      case "overlay-dismiss":
        return this.pointerBlocked() ? this.key("escape") : "none";
      case "help-scroll":
        if (this.state.helpScroll === null) return "none";

        this.state.helpScroll = Math.max(0, intent.top);

        return "none";
    }
  }

  private pointerBlocked(): boolean {
    const { action, assign, confirmation, helpScroll, jump } = this.state;

    return (
      action !== null ||
      assign !== null ||
      confirmation !== null ||
      helpScroll !== null ||
      jump !== null
    );
  }

  private paneAvailable(pane: Focus): boolean {
    const { screen, threadFrom } = this.state;

    if (pane === "sidebar") return screen === "sidebar" || this.layout !== "narrow";

    if (pane === "thread") return screen === "thread";

    return (
      screen !== "sidebar" &&
      (screen !== "thread" || (threadFrom !== null && this.layout === "split"))
    );
  }

  private visibleChannel(): ChannelView | null {
    return this.mainScreen() === "channel" ? this.state.channel : null;
  }

  private paneKeys(pane: Focus): string[] {
    if (pane === "sidebar") return sidebarRows(this.state).map(({ key }) => key);

    if (pane === "thread") {
      const thread = this.state.thread;

      return thread?.replies.map(({ id }) => `message:${id}`) ?? [];
    }

    const channel = this.visibleChannel();

    return channel === null
      ? this.selectableRows().map(({ key }) => key)
      : (channel.threads ?? []).map(({ root }) => `thread:${root.id}`);
  }

  private paneIndex(pane: Focus, keys: readonly string[]): number {
    if (pane === "sidebar") return clampIndex(this.state.sidebarIndex, keys.length);

    if (pane === "thread") return clampIndex(this.state.threadIndex - 1, keys.length);

    const channel = this.visibleChannel();

    if (channel !== null) {
      return channel.selected === null
        ? keys.length - 1
        : keys.indexOf(`thread:${channel.selected}`);
    }

    return selectedIndex(
      this.state,
      keys.map((key) => ({ key })),
    );
  }

  private selectPaneItem(pane: Focus, keys: readonly string[], index: number): boolean {
    const key = keys[index];

    if (key === undefined) return false;

    if (pane === "sidebar") {
      this.state.sidebarIndex = index;

      return true;
    }

    if (pane === "thread") {
      this.state.threadIndex = index + 1;

      return true;
    }

    const channel = this.visibleChannel();

    if (channel === null) {
      this.select(key, index);
    } else {
      const root = channel.threads?.[index]?.root;

      if (root === undefined) return false;

      channel.selected = root.id;
      channel.landing = false;

      if (index === keys.length - 1) channel.newCount = 0;
    }

    return true;
  }

  private clickItem(pane: Focus, key: string, open: boolean): KeyResult | Promise<KeyResult> {
    if (this.pointerBlocked() || !this.paneAvailable(pane)) return "none";

    const keys = this.paneKeys(pane);
    const index = keys.indexOf(key);

    if (pane === "thread" && key === `message:${this.state.thread?.root.id}`) {
      this.state.focus = "thread";
      this.pointerItem = null;

      return "redraw";
    }

    if (!this.selectPaneItem(pane, keys, index)) {
      this.pointerItem = null;

      return "none";
    }

    const focused = this.activeFocus() === pane;
    const previous = this.pointerItem;
    const repeated = previous?.pane === pane && previous.key === key;
    this.state.focus = pane;
    this.pointerItem = { pane, key };

    if (pane === "sidebar" || repeated || (open && focused)) {
      return this.key("return").then((result) => (result === "none" ? "redraw" : result));
    }

    return "redraw";
  }

  private scrollPane(pane: Focus, visible: readonly string[], scroll: number): KeyResult {
    if (this.pointerBlocked() || !this.paneAvailable(pane)) return "none";

    const top = Math.max(0, scroll);
    const channel = pane === "feed" ? this.visibleChannel() : null;

    if (channel !== null) this.syncViewport({ channelScroll: top });
    else if (this.activeFocus() === pane && pane !== "sidebar") this.syncViewport({ scroll: top });

    const keys = this.paneKeys(pane);
    const index = this.paneIndex(pane, keys);
    const key = keys[index];

    if (key === undefined || visible.includes(key)) return "none";

    const shown = new Set(visible);
    let nearest = -1;

    for (const [next, candidate] of keys.entries()) {
      if (
        shown.has(candidate) &&
        (nearest < 0 || Math.abs(next - index) < Math.abs(nearest - index))
      ) {
        nearest = next;
      }
    }

    return this.selectPaneItem(pane, keys, nearest) ? "redraw" : "none";
  }

  private clickShortcut({
    key,
    pane,
    item,
    ctrl,
    shift,
  }: Extract<WatchIntent, { kind: "shortcut" }>): KeyResult | Promise<KeyResult> {
    const { action, assign, confirmation, jump } = this.state;
    const enter = key === "return" || key === "enter" || key === "kpenter";

    if (key === "y" || (enter && (action !== null || assign !== null || confirmation !== null))) {
      return "none";
    }

    if (key === "t" && ctrl) return "none";

    if (key === "t" && jump !== null) {
      const chosen =
        item === undefined
          ? jump.results[jump.index]
          : jump.results.find(({ key }) => key === item);

      const target = chosen?.target;

      return this.askToTake(target?.kind === "thread" ? target.task : undefined);
    }

    let changed = false;

    if (pane !== undefined && !this.pointerBlocked()) {
      if (!this.paneAvailable(pane)) return "none";

      const staticRoot = pane === "thread" && item === `message:${this.state.thread?.root.id}`;

      if (key === "d" && staticRoot) return this.askToDelete(this.state.thread?.root);

      if (item !== undefined && !staticRoot) {
        const keys = this.paneKeys(pane);

        if (!this.selectPaneItem(pane, keys, keys.indexOf(item))) return "none";
      }

      changed = this.activeFocus() !== pane || item !== undefined;
      this.state.focus = pane;
    }

    if (key === "t") {
      const result = this.pointerBlocked() ? "none" : this.askToTake(this.selectedTask());

      return result === "none" && changed ? "redraw" : result;
    }

    return this.key(enter ? "return" : key, ctrl, shift).then((result) =>
      result === "none" && changed ? "redraw" : result,
    );
  }

  private selectJump(key: string, open: boolean): KeyResult | Promise<KeyResult> {
    const jump = this.state.jump;
    const index = jump?.results.findIndex((entry) => entry.key === key) ?? -1;

    if (jump === null || index < 0) return "none";

    if (!open && jump.index === index) return "none";

    jump.index = index;

    return open ? this.jumpKey("return", true, false, 0) : "redraw";
  }

  private clickOverlayItem(key: string): KeyResult | Promise<KeyResult> {
    const { action, assign, snapshot } = this.state;

    if (action?.kind === "menu") {
      const choice = action.choices.find(({ action }) => key === `action:${action}`);

      if (choice === undefined) return "none";

      const task = this.selectedTask();

      if (choice.action === "take")
        return this.askToTake(task?.id === choice.id ? task : undefined);

      return this.choose(choice, task);
    }

    if (assign === null || snapshot === null) return "none";

    const agents = assignableAgents(snapshot.agents, snapshot.status.me.name);

    const position =
      key === "anyone" ? 0 : agents.findIndex(({ name }) => key === `agent:${name}`) + 1;

    if (key !== "anyone" && position === 0) return "none";

    assign.index = position;

    return this.assignKey(true, false, 0);
  }

  private askToTake(task: Task | undefined): KeyResult {
    if (
      this.writer === undefined ||
      task === undefined ||
      !this.allowedActions(task).includes("take")
    ) {
      return "none";
    }

    this.state.action = null;
    this.closeJump();
    this.state.confirmation = { action: "take", id: task.id, label: `Take #${task.id}? y/n` };

    return "redraw";
  }

  private askToDelete(selected: Message | undefined): KeyResult {
    const { snapshot, thread } = this.state;

    if (
      this.writer === undefined ||
      !writable(snapshot?.status) ||
      thread === null ||
      !deletableMessage(selected, thread.task)
    ) {
      return "none";
    }

    this.state.confirmation = {
      action: "delete",
      id: selected.id,
      label: `Delete message #${selected.id}? y/n`,
    };

    return "redraw";
  }

  /** Handles one key by its name, as OpenTUI reports it. */
  async key(name: string, ctrl = false, shift = false): Promise<KeyResult> {
    this.pointerItem = null;

    if (this.signedOut) return name === "q" ? "quit" : "none";

    if (ctrl && name === "c") return "quit";

    if (this.state.actionBusy) return "none";

    const panel = this.state.action;

    if (name === "q" && panel?.kind !== "input" && this.state.jump === null) return "quit";

    const back = name === "escape" || name === "backspace";
    const enter = name === "return" || name === "enter";
    const step = stepFor(name, 5);

    if (this.state.confirmation !== null) {
      return ctrl && !back ? "none" : this.confirmKey(name, back);
    }

    if (this.state.assign !== null) return this.assignKey(enter, back, step);

    if (panel !== null) return this.actionKey(name, back, enter, step);

    if (this.state.jump !== null) return this.jumpKey(name, enter, shift, step);

    const expired = this.state.notice !== null || this.state.actionError !== null;
    this.state.notice = null;
    this.state.actionError = null;

    if (expired) this.onChange();

    if (name === "?") {
      this.state.helpScroll = this.state.helpScroll === null ? 0 : null;

      return "redraw";
    }

    if (this.state.helpScroll !== null) {
      if (back) this.state.helpScroll = null;
      else if (step !== 0) this.state.helpScroll = Math.max(0, this.state.helpScroll + step);
      else return "none";

      return "redraw";
    }

    if (name === "f5" || (ctrl && name === "r")) {
      if (this.mainScreen() === "tasks" && this.state.doneStatus !== "idle") {
        this.completedDirty = true;
      }

      await this.load();

      if (this.state.agent !== null && !this.signedOut) {
        await this.readAgent(this.state.agent);
      }

      return "redraw";
    }

    if ((ctrl && name === "k") || name === "/") return this.openJump();

    if (back) {
      const previous = this.back();

      if (
        previous === "none" &&
        name === "escape" &&
        !this.state.compact &&
        this.layout === "narrow" &&
        ["channel", "pings", "tasks", "agents", "channels"].includes(this.state.screen)
      ) {
        return this.show("sidebar");
      }

      return previous;
    }

    if (name === "tab" && this.layout !== "narrow") return this.cycleFocus(shift);

    switch (name) {
      case "h":
        if (this.layout === "narrow") return this.show("sidebar");
        break;
      case "p":
        return this.show("pings");
      case "T":
        return this.showTasks();
      case "a":
        return this.layout !== "narrow" && !this.state.compact
          ? this.focusSidebarGroup("agent")
          : this.show("agents");
      case "c":
        return this.layout !== "narrow" && !this.state.compact
          ? this.focusSidebarGroup("channel")
          : this.showChannels();
      case "[":
      case "]":
        return this.cycleChannel(name === "[" ? -1 : 1);
    }

    const focus = this.activeFocus();
    const screen = this.mainScreen();

    if (focus === "feed" && screen === "tasks") {
      const filtered = this.filterTasks(name);

      if (filtered !== null) return filtered;
    }

    if (this.writer !== undefined && writable(this.state.snapshot?.status)) {
      switch (name) {
        case "C":
          return this.openChannelForm();
        case "n":
        case "N":
          if (focus !== "feed") break;

          if (name === "n" && screen === "channels") return this.openChannelForm();

          if (name === "n" && screen === "agent") return this.messageAgent(false);

          if (this.state.channel !== null) {
            return this.openForm(this.channelForm(this.state.channel.name, name === "N"));
          }

          break;
        case "r": {
          const id = this.selectedTarget();

          if (id !== undefined) return this.openReply(id);
          break;
        }

        case "m":
          return this.taskMenu();
        case "t":
        case "o":
        case "A": {
          const task = this.selectedTask();
          const action = name === "t" ? "take" : name === "o" ? "reopen" : "assign";

          if (task !== undefined && this.allowedActions(task).includes(action)) {
            return this.choose({ action, id: task.id, label: TASK_LABELS[action] }, task);
          }

          break;
        }

        case "d": {
          if (focus === "feed" && screen === "agent") return this.messageAgent(true);

          if (focus === "thread") return this.askToDelete(this.selectedMessage());

          break;
        }
      }
    }

    if (focus === "sidebar") return this.sidebarKey(enter, step);

    if (focus === "thread") {
      const count = this.state.thread?.replies.length ?? 0;

      if (step === 0 || count === 0) return "none";

      this.state.threadIndex = clampIndex(this.state.threadIndex - 1 + step, count) + 1;

      return "redraw";
    }

    const channel = this.state.channel;

    if (channel !== null && (this.state.screen === "channel" || this.state.screen === "thread")) {
      return this.feedKey(channel, name, enter, step);
    }

    const list = this.selectableRows();
    const index = selectedIndex(this.state, list);

    if (step !== 0 && list.length > 0) {
      const next = clampIndex(index + step, list.length);
      this.select(list[next]?.key ?? null, next);

      return "redraw";
    }

    const row = list[index];

    if (row === undefined) return "none";

    if (row.ping && name === "x") {
      this.state.cleared.add(row.key);

      return "redraw";
    }

    if (!enter) return "none";

    this.select(row.key, index);

    if (row.agent !== undefined) return this.openAgent(row.agent);

    if (row.channel !== undefined) return this.openChannel(row.channel);

    if (row.target !== undefined) return this.openThread(row.target);

    return "none";
  }

  activeFocus(): WatchState["focus"] {
    const { focus, screen, threadFrom } = this.state;

    if (screen === "sidebar" || (this.layout !== "narrow" && focus === "sidebar")) return "sidebar";

    if (
      screen === "thread" &&
      (threadFrom === null || this.layout !== "split" || focus === "thread")
    ) {
      return "thread";
    }

    return "feed";
  }

  private filterTasks(name: string): KeyResult | null {
    const current = TASK_FILTERS.indexOf(this.state.taskFilter);
    const length = TASK_FILTERS.length;
    const step = name === "left" ? -1 : name === "right" || name === "f" ? 1 : 0;
    const index = step === 0 ? Number(name) - 1 : (current + step + length) % length;
    const filter = TASK_FILTERS[index];

    if (filter === undefined) return null;

    if (filter === this.state.taskFilter) return "none";

    this.state.taskFilter = filter;
    this.state.scroll = 0;
    this.select(null, 0);
    this.reconcileSelection();

    if (filter !== "active") void this.ensureCompleted();

    return "redraw";
  }

  private cycleFocus(reverse: boolean): KeyResult {
    const { screen } = this.state;
    const panes: WatchState["focus"][] = ["sidebar"];

    const replaced =
      screen === "thread" && (this.layout !== "split" || this.state.threadFrom === null);

    if (!replaced) panes.push("feed");

    if (screen === "thread") panes.push("thread");

    const index = panes.indexOf(this.activeFocus());
    const next = panes[(index + (reverse ? panes.length - 1 : 1)) % panes.length];

    if (next === undefined) return "none";

    this.state.focus = next;

    if (next === "sidebar") this.selectCurrentSidebarPlace();

    return "redraw";
  }

  private selectCurrentSidebarPlace(): void {
    const key = activeSidebarKey(this.state);

    const index = sidebarRows(this.state).findIndex((row) => row.key === key);

    if (index >= 0) this.state.sidebarIndex = index;
  }

  private focusSidebarGroup(kind: "agent" | "channel"): KeyResult {
    const rows = sidebarRows(this.state);
    const current = activeSidebarKey(this.state);
    const active = rows.findIndex((row) => row.kind === kind && row.key === current);
    const index = active < 0 ? rows.findIndex((row) => row.kind === kind) : active;

    if (index >= 0) this.state.sidebarIndex = index;

    this.state.focus = "sidebar";

    return "redraw";
  }

  private sidebarKey(enter: boolean, step: number): KeyResult | Promise<KeyResult> {
    const list = sidebarRows(this.state);

    if (step !== 0) {
      this.state.sidebarIndex = clampIndex(this.state.sidebarIndex + step, list.length);

      return "redraw";
    }

    const row = list[this.state.sidebarIndex];

    if (!enter || row === undefined) return "none";

    switch (row.kind) {
      case "jump":
        return this.openJump();
      case "pings":
        return this.show("pings");
      case "tasks":
        return this.showTasks();
      case "channel":
      case "direct":
        return this.openChannel(row.channel.name);
      case "agent":
        return this.openAgent(row.agent.name);
    }
  }

  private feedKey(channel: ChannelView, name: string, enter: boolean, step: number): KeyResult {
    const threads = channel.threads ?? [];
    const last = threads.length - 1;

    const index =
      channel.selected === null
        ? last
        : threads.findIndex(({ root }) => root.id === channel.selected);

    const snapshot = this.state.snapshot;

    if (name === "space" && snapshot !== null) {
      const pending = pendingFeedTargets(snapshot, this.state.cleared, this.now(), channel.name);

      if (pending.size === 0) return "none";

      const next = threads.find(
        ({ root, task }, at) =>
          at > index && (pending.has(root.id) || (task !== null && pending.has(task.id))),
      );

      if (next === undefined) return this.show("pings");

      channel.landing = false;
      channel.selected = next.root.id;

      return "redraw";
    }

    if (index < 0) return "none";

    if (step !== 0) {
      const next = clampIndex(index + step, threads.length);

      channel.landing = false;
      channel.selected = next === last ? null : (threads[next]?.root.id ?? null);

      if (next === last) channel.newCount = 0;

      return "redraw";
    }

    const thread = threads[index];

    if (thread === undefined) return "none";

    if (name === "x" || enter) {
      const pending =
        snapshot === null
          ? []
          : pings(snapshot, this.state.cleared, this.now()).filter(
              (ping) =>
                ping.target === thread.root.id &&
                ping.channel === channel.name &&
                ping.event !== undefined,
            );

      if (enter) {
        for (const ping of pending) this.state.cleared.add(ping.key);

        return this.openThread(thread.root.id);
      }

      const ping = pending[0];

      if (ping !== undefined) {
        this.state.cleared.add(ping.key);

        return "redraw";
      }
    }

    return "none";
  }

  private selectableRows(): SelectableRow[] {
    const { compact, snapshot } = this.state;
    const screen = this.mainScreen();

    if (snapshot === null) return [];

    if (compact) {
      return rows(this.state, this.now()).map(({ key, target, ping }) => ({
        key,
        target: target ?? undefined,
        ping,
      }));
    }

    if (screen === "pings") {
      return pings(snapshot, this.state.cleared, this.now()).map((ping) => ({
        key: ping.key,
        target: ping.target ?? undefined,
        ping: ping.kind,
      }));
    }

    if (screen === "tasks") {
      return taskRows(snapshot, this.now(), this.state.taskFilter).map((task) => ({
        key: `task:${task.id}`,
        target: task.id,
      }));
    }

    if (screen === "agent") return agentRows(this.state);

    if (screen === "agents" || screen === "channels") {
      return sidebarRows(this.state).flatMap((row): SelectableRow[] => {
        if (screen === "agents" && row.kind === "agent") {
          return [{ key: row.key, agent: row.agent.name }];
        }

        if (screen === "channels" && (row.kind === "channel" || row.kind === "direct")) {
          return [{ key: row.key, channel: row.channel.name }];
        }

        return [];
      });
    }

    return stackedGroups({ ...this.state, screen }, this.now()).flatMap((group) => group.rows);
  }

  private openAgent(name: string): KeyResult {
    if (this.state.screen === "agent" && this.state.agent?.name === name) return "none";

    this.visit("agent");
    const agent: AgentView = { name, messages: [], loading: false, error: null };
    this.state.agent = agent;
    this.rememberJump({ kind: "agent", name }, name, null);
    this.reconcileSelection();

    void this.readAgent(agent).then(() => this.onChange());

    return "redraw";
  }

  private messageAgent(preferExisting: boolean): KeyResult {
    const snapshot = this.state.snapshot;
    const recipient = agentRecipient(this.state);

    if (snapshot === null || recipient === null) return "none";

    const channel = directChannel(snapshot.status.me.name, recipient);

    if (preferExisting && snapshot.channels.some(({ name }) => name === channel)) {
      return this.openChannel(channel);
    }

    return this.openForm({ action: "dm", channel, recipient, title: `Message ${recipient}` });
  }

  private showChannels(): KeyResult {
    const current = this.state.channel?.name;
    const result = this.show("channels");

    if (current !== undefined && result === "redraw") {
      const key = `channel:${current}`;
      const index = this.selectableRows().findIndex((row) => row.key === key);

      if (index >= 0) this.select(key, index);
    }

    return result;
  }

  private cycleChannel(step: -1 | 1): KeyResult {
    const channels = sidebarRows(this.state).flatMap((row) =>
      row.kind === "channel" ? [row.channel.name] : [],
    );

    if (channels.length === 0) return "none";

    const current = this.state.channel?.name;
    const previous = channels.indexOf(current ?? "");
    const index = previous < 0 && step < 0 ? 0 : previous;
    const next = channels[(index + step + channels.length) % channels.length];

    if (next === undefined || next === current) return "none";

    return this.openChannel(next, { replace: true });
  }

  private channel(name: string): ChannelView {
    const existing = this.channels.get(name);

    if (existing !== undefined) return existing;

    const channel: ChannelView = {
      name,
      threads: null,
      error: null,
      selected: null,
      newCount: 0,
      scroll: 0,
    };

    this.channels.set(name, channel);

    return channel;
  }

  private openChannel(
    name: string,
    options: { refresh?: boolean; replace?: boolean } = {},
  ): KeyResult {
    if (this.state.screen === "channel" && this.state.channel?.name === name) {
      this.state.focus = "feed";

      return "redraw";
    }

    if (!options.replace || this.state.screen !== "channel") this.visit("channel");

    const channel = this.channel(name);

    this.state.channel = channel;
    this.state.focus = "feed";
    this.rememberJump({ kind: "channel", name }, channelLabel(name), name);

    if (options.refresh !== false) void this.readChannel(channel).then(() => this.onChange());

    return "redraw";
  }

  private async readAgent(agent: AgentView): Promise<void> {
    if (agent.loading) return;

    agent.loading = true;

    try {
      this.onChange();

      const messages = await this.source.agentMessages(agent.name, null, AGENT_RECENT_LIMIT);

      if (this.signedOut || this.state.agent !== agent) return;

      agent.messages = [...messages]
        .sort((left, right) => right.createdAt - left.createdAt || right.id - left.id)
        .slice(0, AGENT_RECENT_LIMIT);
      agent.error = null;
      this.reconcileSelection();
    } catch (cause) {
      if (refused(cause)) this.signOut(message(cause));
      else agent.error = message(cause);
    } finally {
      agent.loading = false;
    }
  }

  private async readChannel(channel: ChannelView): Promise<void> {
    const request = ++this.channelRequest;

    const current = () =>
      !this.signedOut && this.channelRequest === request && this.state.channel === channel;

    try {
      const threads = await this.source.threads(channel.name, CHANNEL_THREAD_LIMIT);

      if (!current()) return;

      const ordered = [...threads].sort(
        (left, right) => left.lastAt - right.lastAt || left.root.id - right.root.id,
      );

      const snapshot = this.state.snapshot;

      if (channel.threads === null && snapshot !== null) {
        const pending = pendingFeedTargets(snapshot, this.state.cleared, this.now(), channel.name);

        const first = ordered.find(
          ({ root, task }) => pending.has(root.id) || (task !== null && pending.has(task.id)),
        );

        channel.selected = first?.root.id ?? null;
        channel.landing = first !== undefined;
      } else if (channel.selected !== null && channel.threads !== null) {
        const latest = channel.threads.reduce((largest, { root }) => Math.max(largest, root.id), 0);
        channel.newCount += ordered.filter(({ root }) => root.id > latest).length;

        if (!ordered.some(({ root }) => root.id === channel.selected)) {
          channel.selected = ordered[0]?.root.id ?? null;
        }
      }

      channel.threads = ordered;
      channel.error = null;

      for (const { root, task } of ordered) {
        if (!root.deleted) this.state.subjects.set(root.id, task?.brief ?? root.body);
      }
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
    const focus = this.activeFocus();

    if (focus === "sidebar") return undefined;

    if (focus === "thread") return this.state.thread?.root.id;

    const { channel, screen } = this.state;

    if (channel !== null && (screen === "channel" || screen === "thread")) {
      return channel.selected ?? channel.threads?.at(-1)?.root.id;
    }

    return this.selectedRow()?.target;
  }

  private selectedMessage(): Message | undefined {
    const { thread, threadIndex } = this.state;

    return threadIndex === 0 ? thread?.root : thread?.replies[threadIndex - 1];
  }

  copyText(): string | undefined {
    if (this.signedOut) return undefined;

    const focus = this.activeFocus();

    const message =
      focus === "thread"
        ? this.selectedMessage()
        : focus === "feed"
          ? this.selectedFeedMessage()
          : undefined;

    if (message === undefined || message.deleted) return undefined;

    return `#${message.id} ${safeText(message.author)}\n${safeText(message.body)}`;
  }

  private selectedFeedMessage(): Message | undefined {
    const channel = this.visibleChannel();

    if (channel !== null) {
      const id = channel.selected ?? channel.threads?.at(-1)?.root.id;

      return channel.threads?.find(({ root }) => root.id === id)?.root;
    }

    const { snapshot, cleared } = this.state;
    const key = this.selectedRow()?.key;

    if (snapshot === null || key === undefined) return undefined;

    if (this.mainScreen() === "pings") {
      return (
        pings(snapshot, cleared, this.now()).find((ping) => ping.key === key)?.event?.message ??
        undefined
      );
    }

    if (this.mainScreen() === "agent") {
      const row = agentRows(this.state).find((entry) => entry.key === key);

      return row?.kind === "message" ? row.message : undefined;
    }

    return undefined;
  }

  private selectedTask(): Task | undefined {
    const id = this.selectedTarget();

    if (id === undefined) return undefined;

    if (this.activeFocus() === "thread") return this.state.thread?.task ?? undefined;

    return this.taskAt(id);
  }

  private taskAt(id: number): Task | undefined {
    const { snapshot, thread, channel } = this.state;

    return (
      snapshot?.tasks.find((task) => task.id === id) ??
      (thread?.task?.id === id ? thread.task : undefined) ??
      channel?.threads?.find(({ task }) => task?.id === id)?.task ??
      snapshot?.pending.find(({ task }) => task?.id === id)?.task ??
      undefined
    );
  }

  private allowedActions(task: Task): OwnerAction[] {
    const { snapshot } = this.state;

    if (snapshot === null) return [];

    return ownerActions(
      { ...task, stale: staleByTime(task, snapshot, this.now()) },
      snapshot.status,
    );
  }

  private taskMenu(): KeyResult {
    const task = this.selectedTask();

    if (task === undefined) return "none";

    const choices = this.allowedActions(task).map((action) => ({
      action,
      id: task.id,
      label: action === "reopen" && task.state === "taken" ? "Clear hold" : TASK_LABELS[action],
    }));

    if (choices.length === 0) return "none";

    this.state.actionError = null;
    this.state.action = { kind: "menu", title: `#${task.id} · ${task.brief}`, choices, index: 0 };

    return "redraw";
  }

  private actionKey(
    name: string,
    back: boolean,
    enter: boolean,
    step: number,
  ): KeyResult | Promise<KeyResult> {
    const panel = this.state.action;

    if (panel === null) return "none";

    if (back) {
      this.state.action = null;
      this.state.actionError = null;

      return "redraw";
    }

    if (panel.kind === "input") {
      if (name !== "tab" || !("channel" in panel.form) || panel.form.action === "dm") return "none";

      return this.openForm(this.channelForm(panel.form.channel, panel.form.action === "post"));
    }

    if (enter) {
      const choice = panel.choices[panel.index];

      return choice === undefined ? "none" : this.choose(choice, this.selectedTask());
    }

    if (step === 0) return "none";

    panel.index = clampIndex(panel.index + step, panel.choices.length);

    return "redraw";
  }

  private openForm(form: Form | null): KeyResult {
    if (form === null) return "none";

    this.state.actionError = null;
    this.state.action = { kind: "input", form };

    return "redraw";
  }

  private openChannelForm(): KeyResult {
    return this.openForm({ action: "createChannel", title: "New channel" });
  }

  private openReply(id: number): KeyResult {
    return this.openForm({
      action: "reply",
      id,
      title: `Reply as ${this.state.snapshot?.status.me.name ?? ""}`,
    });
  }

  private channelForm(channel: string, asTask: boolean): Form | null {
    if (isDirectChannel(channel)) {
      const me = this.state.snapshot?.status.me.name;
      const recipient = me === undefined ? null : directRecipient(channel, me);

      if (asTask || recipient === null) return null;

      return { action: "dm", channel, recipient, title: `Message ${recipient}` };
    }

    const label = channelLabel(channel);

    return {
      action: asTask ? "new" : "post",
      channel,
      title: asTask ? `New task in ${label}` : `Message ${label}`,
    };
  }

  private choose({ action, id }: Choice, task?: Task): KeyResult | Promise<KeyResult> {
    if (this.writer === undefined || !writable(this.state.snapshot?.status)) return "none";

    this.state.action = null;

    switch (action) {
      case "reply":
        return this.openReply(id);
      case "done":
      case "release": {
        const label = action === "done" ? "Result" : "Handoff note";

        return this.openForm({ action, id, title: `${label} for #${id}` });
      }

      case "take":
        return task?.id === id && this.allowedActions(task).includes("take")
          ? this.takeTask(id)
          : "none";
      case "assign":
        this.state.assign = { id, index: 0 };

        return "redraw";
      case "reopen":
        this.state.confirmation = {
          action,
          id,
          label: task?.state === "taken" ? `Clear the hold on #${id}? y/n` : `Reopen #${id}? y/n`,
        };

        return "redraw";
    }
  }

  private takeTask(id: number): Promise<KeyResult> {
    const writer = this.writer;

    if (writer === undefined) return Promise.resolve("none");

    return this.writeAction(async () => {
      await writer.take(id, null);

      return `Took #${id}`;
    });
  }

  private assignKey(enter: boolean, back: boolean, step: number): KeyResult {
    const { assign, snapshot } = this.state;

    if (assign === null || snapshot === null) return "none";

    if (back) {
      this.state.assign = null;

      return "redraw";
    }

    const agents = assignableAgents(snapshot.agents, snapshot.status.me.name);

    if (step !== 0) {
      assign.index = clampIndex(assign.index + step, agents.length + 1);

      return "redraw";
    }

    if (!enter) return "none";

    const assignee = agents[assign.index - 1]?.name ?? null;
    this.state.assign = null;
    this.state.confirmation = {
      action: "assign",
      id: assign.id,
      assignee,
      label: `Assign #${assign.id} to ${assignee ?? "anyone"}? y/n`,
    };

    return "redraw";
  }

  private confirmKey(name: string, back: boolean): KeyResult | Promise<KeyResult> {
    const { confirmation, snapshot } = this.state;

    if (confirmation === null || (!back && name !== "n" && name !== "y")) return "none";

    this.state.confirmation = null;
    const writer = this.writer;

    if (name !== "y" || writer === undefined || !writable(snapshot?.status)) return "redraw";

    const { action, id, assignee } = confirmation;

    if (action === "take") {
      const task = this.taskAt(id);

      return task !== undefined && this.allowedActions(task).includes("take")
        ? this.takeTask(id)
        : "redraw";
    }

    return this.writeAction(async () => {
      switch (action) {
        case "assign":
          await writer.assign(id, assignee ?? null);

          return `Task #${id} assigned to ${assignee ?? "anyone"}`;
        case "reopen":
          await writer.reopen(id);

          return `Task #${id} reopened`;
        case "delete":
          await writer.deleteMessage(id);

          return `Message #${id} deleted`;
      }
    }, action === "reopen");
  }

  updateInput(value: string): void {
    const { action, jump } = this.state;

    if (jump !== null) this.updateJump(jump, value);
    else if (action?.kind === "input") this.state.drafts.set(draftKey(action.form), value);
  }

  submit(text: string): Promise<KeyResult> {
    const panel = this.state.action;
    const writer = this.writer;

    if (
      panel?.kind !== "input" ||
      writer === undefined ||
      this.state.actionBusy ||
      !writable(this.state.snapshot?.status)
    ) {
      return Promise.resolve("none");
    }

    const { form } = panel;
    this.updateInput(text);
    let body = text.trim();

    if (body === "") {
      this.state.actionError =
        form.action === "createChannel" ? "Enter a channel name" : "Enter some text to continue";

      return Promise.resolve("redraw");
    }

    if (form.action === "createChannel") {
      const parsed = ChannelName.safeParse(body.replace(/^#/, ""));

      if (!parsed.success) {
        this.state.actionError = `Bad channel name: ${parsed.error.issues[0]?.message ?? ""}`;

        return Promise.resolve("redraw");
      }

      body = parsed.data;
    } else if (form.action !== "done" && form.action !== "release") {
      const bytesOver = new TextEncoder().encode(body).length - MAX_BODY_BYTES;

      if (bytesOver > 0) {
        this.state.actionError = `Text is ${bytesOver} UTF-8 bytes over the ${MAX_BODY_BYTES}-byte limit.`;

        return Promise.resolve("redraw");
      }
    }

    return this.writeAction(async () => {
      const notice = await this.sendForm(writer, form, body);
      this.state.drafts.delete(draftKey(form));

      return notice;
    }, form.action === "done");
  }

  private async sendForm(writer: WatchWriter, form: Form, body: string): Promise<string> {
    switch (form.action) {
      case "createChannel": {
        const channel = await writer.createChannel(body, false, []);
        this.openChannel(channel.name, { refresh: false });

        return `Created ${channelLabel(channel.name)}`;
      }

      case "new": {
        const result = await writer.addTask(form.channel, body, null);

        return `Task #${result.message.id} added`;
      }

      case "post":
        await writer.post({ replyTo: null, channel: form.channel, kind: "note", body });

        return `Posted in ${channelLabel(form.channel)}`;
      case "dm": {
        const result = await writer.dm(form.recipient, body);

        if (this.state.channel?.name !== result.message.channel) {
          this.openChannel(result.message.channel, { refresh: false });
        }

        return `Messaged ${form.recipient}`;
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
  }

  private writeAction(write: () => Promise<string>, refreshDone = false): Promise<KeyResult> {
    return this.withAction(async () => {
      this.state.notice = await write();
      this.state.action = null;

      if (refreshDone && this.state.doneStatus !== "idle") this.completedDirty = true;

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

  private reconcileSelection(): void {
    if (this.mainScreen() === "channel" || this.mainScreen() === "sidebar") return;

    const rows = this.selectableRows();
    const index = selectedIndex(this.state, rows);
    this.select(rows[index]?.key ?? null, index);
  }

  private mainScreen(): WatchState["screen"] {
    return this.state.threadFrom ?? this.state.screen;
  }

  private location(): Location {
    const { screen, section, channel, agent, selected, selectedIndex, scroll, focus } = this.state;

    return { screen, section, channel, agent, selected, selectedIndex, scroll, focus };
  }

  private visit(screen: WatchState["screen"]): void {
    if (this.state.threadFrom !== null) this.back();

    this.trail.push(this.location());
    this.clearThread();
    this.state.screen = screen;
    this.state.section = null;
    this.state.channel = null;
    this.state.agent = null;
    this.state.selected = null;
    this.state.selectedIndex = 0;
    this.state.scroll = 0;
    this.state.focus = screen === "sidebar" ? "sidebar" : "feed";
  }

  private show(screen: WatchState["screen"]): KeyResult {
    if (screen === this.state.screen) {
      if (this.state.focus !== "sidebar") return "none";

      this.state.focus = "feed";

      return "redraw";
    }

    if (screen === "sidebar") {
      this.state.sidebarPlace = activeSidebarKey(this.state) ?? undefined;
      this.selectCurrentSidebarPlace();
    }

    this.visit(screen);
    this.reconcileSelection();

    if (screen === "tasks") void this.ensureCompleted();

    return "redraw";
  }

  private showTasks(): KeyResult | Promise<KeyResult> {
    const result = this.show("tasks");
    const pending = this.ensureCompleted();

    if (pending === null) return result;

    if (result === "redraw") this.onChange();

    return pending.then(() => "redraw");
  }

  private clearThread(): void {
    this.threadRequest += 1;
    this.state.thread = null;
    this.state.threadId = null;
    this.state.threadFrom = null;
    this.state.opening = null;
    this.state.threadError = null;
    this.state.threadIndex = 0;
  }

  private back(): KeyResult {
    const previous = this.trail.pop();

    if (previous === undefined) return "none";

    if (this.state.threadFrom !== null) {
      // Selection can move in the main pane while a thread is open beside it.
      previous.selected = this.state.selected;
      previous.selectedIndex = this.state.selectedIndex;
      previous.scroll = this.state.scroll;
    }

    this.clearThread();
    Object.assign(this.state, previous);

    return "redraw";
  }

  /** Navigate directly, independently of the highlighted row. */
  navigate(thread: number | null, place?: WatchPlace): KeyResult {
    this.pointerItem = null;

    if (this.state.actionBusy || this.signedOut) return "none";

    const overlay =
      this.state.helpScroll !== null ||
      this.state.action !== null ||
      this.state.jump !== null ||
      this.state.confirmation !== null ||
      this.state.assign !== null;

    this.state.helpScroll = null;
    this.state.action = null;
    this.state.actionError = null;
    this.state.confirmation = null;
    this.state.assign = null;
    this.closeJump();

    if (thread !== null) {
      const alreadyOpen = this.state.threadId === thread;

      if (!alreadyOpen) return this.openThread(thread);

      return overlay ? "redraw" : "none";
    }

    if (place !== undefined) {
      const result = "channel" in place ? this.openChannel(place.channel) : this.show(place.view);

      return overlay && result === "none" ? "redraw" : result;
    }

    if (
      this.trail.length === 0 &&
      this.state.screen === "channel" &&
      this.state.channel?.name === GENERAL
    ) {
      return overlay ? "redraw" : "none";
    }

    this.trail.length = 0;
    this.clearThread();
    Object.assign(this.state, {
      screen: this.state.compact ? "board" : "channel",
      section: null,
      channel: this.state.compact ? null : this.channel(GENERAL),
      agent: null,
      selected: null,
      selectedIndex: 0,
      scroll: 0,
      focus: "feed",
    });

    if (this.state.channel !== null) {
      void this.readChannel(this.state.channel).then(() => this.onChange());
    }

    return "redraw";
  }

  /** Opens a thread while preserving the previous main pane and its selection. */
  openThread(id: number): KeyResult {
    const request = ++this.threadRequest;

    if (this.state.screen !== "thread") {
      this.trail.push(this.location());
      this.state.threadFrom = this.state.screen;
      this.state.screen = "thread";
    }

    this.state.thread = null;
    this.state.threadError = null;
    this.state.threadId = id;
    this.state.threadIndex = 0;
    this.state.opening = id;

    if (this.state.focus === "sidebar") this.state.focus = "feed";

    void this.readThread(id, request).then(() => this.onChange());

    return "redraw";
  }

  private async readThread(id: number, request: number): Promise<void> {
    const current = () =>
      !this.signedOut && this.threadRequest === request && this.state.threadId === id;

    try {
      const thread = await this.source.thread(id);

      if (!current()) return;

      if (this.state.opening !== null) {
        const { root, task } = thread;

        this.rememberJump(
          { kind: "thread", id: root.id, task: task ?? undefined },
          `#${root.id} ${root.deleted ? "(deleted)" : (task?.brief ?? root.body)}`,
          root.channel,
        );
      }

      const selected = this.selectedMessage()?.id;
      this.state.thread = thread;
      this.state.threadError = null;
      this.state.opening = null;
      this.state.threadIndex = this.threadIndex(thread, selected);
    } catch (cause) {
      if (refused(cause)) this.signOut(message(cause));
      else if (current()) {
        this.state.threadError = message(cause);
        this.state.opening = null;
      }
    }
  }

  private threadIndex(thread: Thread, selected: number | undefined): number {
    if (thread.replies.length === 0) return 0;

    const index = thread.replies.findIndex((reply) => reply.id === selected);

    return index >= 0
      ? index + 1
      : clampIndex(this.state.threadIndex - 1, thread.replies.length) + 1;
  }

  private openJump(): KeyResult {
    this.state.jump = {
      query: "",
      index: 0,
      resultsFocused: false,
      results: this.jumpResults(""),
    };

    void this.ensureCompleted();

    return "redraw";
  }

  private rememberJump(target: JumpResult["target"], label: string, channel: string | null): void {
    if (this.state.compact) return;

    const id = target.kind === "thread" ? target.id : target.name;
    const key = `recent:${target.kind}:${id}`;
    const entry: JumpResult = { group: "Recent", key, label, target };

    this.recent = [
      { entry, channel },
      ...this.recent.filter((item) => item.entry.key !== key),
    ].slice(0, 5);
  }

  private recentJumpResults(snapshot: Snapshot): JumpResult[] {
    const tasks = new Map(this.knownTasks().map((task) => [task.id, task]));

    return this.recent.flatMap(({ entry, channel }): JumpResult[] => {
      const { target } = entry;

      if (channel !== null && !snapshot.channels.some(({ name }) => name === channel)) return [];

      if (target.kind === "agent" && !snapshot.agents.some(({ name }) => name === target.name))
        return [];

      if (target.kind !== "thread") return [entry];

      const task = tasks.get(target.id) ?? target.task;

      if (task?.state === "done") return [];

      return task === undefined
        ? [entry]
        : [
            {
              ...entry,
              label: `#${task.id} ${task.brief}`,
              target: { ...target, task },
            },
          ];
    });
  }

  private closeJump(): void {
    this.state.jump = null;
    this.cancelSearch();
  }

  private cancelSearch(): void {
    this.searchRequest += 1;

    if (this.searchTimer !== null) clearTimeout(this.searchTimer);
    this.searchTimer = null;
  }

  private refreshJumpTasks(): void {
    const jump = this.state.jump;

    if (jump === null) return;

    const selected = jump.results[jump.index]?.key;
    const messages = jump.results.filter(({ key }) => key.startsWith("message:"));
    jump.results = [...this.jumpResults(jump.query), ...messages];
    jump.index = Math.max(
      0,
      jump.results.findIndex(({ key }) => key === selected),
    );
  }

  private updateJump(jump: Jump, query: string): void {
    if (query === jump.query) return;

    this.cancelSearch();
    jump.query = query;
    jump.results = this.jumpResults(query);
    jump.index = 0;
    jump.resultsFocused = false;
    this.state.actionError = null;

    const words = query.trim();

    if (words.length < 3 || words.startsWith("#") || words.startsWith("@")) return;

    const request = this.searchRequest;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.readSearch(jump, words, request);
    }, JUMP_DEBOUNCE_MS);
  }

  private async readSearch(jump: Jump, words: string, request: number): Promise<void> {
    const current = () => this.state.jump === jump && this.searchRequest === request;

    try {
      const messages = await this.source.search(words, 8);

      if (!current()) return;

      const selected = jump.results[jump.index]?.key;
      jump.results = [...this.jumpResults(jump.query), ...this.jumpMessages(messages)];
      const index = jump.results.findIndex((result) => result.key === selected);
      jump.index = index < 0 ? 0 : index;
    } catch (cause) {
      if (refused(cause)) this.signOut(message(cause));
      else if (current()) this.state.actionError = message(cause);
    }

    this.onChange();
  }

  private jumpMessages(messages: Message[]): JumpResult[] {
    const viewer = this.state.snapshot?.status.me.name ?? "";

    return messages
      .filter(({ deleted }) => !deleted)
      .slice(0, 5)
      .map((entry) => {
        const sender = author(entry.author, viewer)
          .map(({ text }) => text)
          .join("");

        return {
          group: "Messages",
          key: `message:${entry.id}`,
          label: `${sender} ${channelLabel(entry.channel)} · ${plainSummary(entry.body)}`,
          target: { kind: "thread", id: entry.root ?? entry.id },
        };
      });
  }

  private jumpResults(query: string): JumpResult[] {
    const { snapshot } = this.state;

    if (snapshot === null) return [];

    const word = query.trim().toLowerCase();
    const numeric = /^#([0-9]+)$/.exec(word)?.[1];

    if (numeric !== undefined) return this.jumpId(Number(numeric));

    const places = sidebarRows(this.state);
    const now = this.now();

    if (word === "") {
      const needs = this.knownTasks()
        .filter((task) => jumpNeedsYou(task, snapshot, now))
        .sort((left, right) => right.id - left.id)
        .slice(0, 5)
        .map((task) => this.jumpTask(task, "Needs you"));

      return [
        ...this.recentJumpResults(snapshot),
        ...needs,
        ...this.jumpChannels(places, ""),
        ...this.jumpAgents(places, ""),
      ];
    }

    const tasks =
      word.startsWith("#") || word.startsWith("@") ? [] : this.jumpTasks(word, snapshot, now);

    const children = word.startsWith("@") ? [] : this.jumpChannels(places, word.replace(/^#/, ""));
    const agents = word.startsWith("#") ? [] : this.jumpAgents(places, word.replace(/^@/, ""));

    return [...tasks, ...children, ...agents];
  }

  private knownTasks(): Task[] {
    const tasks = new Map<number, Task>();
    const { snapshot, thread } = this.state;

    for (const channel of this.channels.values()) {
      for (const { task } of channel.threads ?? []) {
        if (task !== null) tasks.set(task.id, task);
      }
    }

    for (const task of snapshot?.tasks ?? []) tasks.set(task.id, task);

    if (thread?.task != null) tasks.set(thread.task.id, thread.task);

    return [...tasks.values()];
  }

  private jumpTask(task: Task, group: "Tasks" | "Needs you" = "Tasks"): JumpResult {
    return {
      group,
      key: `task:${task.id}`,
      label: `#${task.id} ${task.brief}`,
      target: { kind: "thread", id: task.id, task },
    };
  }

  private jumpId(id: number): JumpResult[] {
    if (!Number.isSafeInteger(id) || id < 1) return [];
    const task = this.knownTasks().find((entry) => entry.id === id);

    if (task !== undefined) return [this.jumpTask(task)];

    return [
      {
        group: "Messages",
        key: `thread:${id}`,
        label: `#${id} ${this.state.subjects.get(id) ?? "Thread"}`,
        target: { kind: "thread", id },
      },
    ];
  }

  private jumpTasks(word: string, snapshot: Snapshot, now: number): JumpResult[] {
    const rank = { open: 1, taken: 2, done: 3 };

    const taskRank = (task: Task): number =>
      jumpNeedsYou(task, snapshot, now) ? 0 : rank[task.state];

    return this.knownTasks()
      .filter(({ brief, id }) => brief.toLowerCase().includes(word) || String(id).includes(word))
      .sort((left, right) => {
        const order = taskRank(left) - taskRank(right);

        if (order !== 0) return order;

        if (left.state === "done") {
          return (right.settledAt ?? 0) - (left.settledAt ?? 0) || right.id - left.id;
        }

        return right.id - left.id;
      })
      .slice(0, 5)
      .map((task) => this.jumpTask(task));
  }

  private jumpChannels(places: ReturnType<typeof sidebarRows>, word: string): JumpResult[] {
    return places
      .flatMap((row): JumpResult[] => {
        if (row.kind !== "channel" && row.kind !== "direct") return [];

        if (!row.label.toLowerCase().includes(word) && !row.channel.name.includes(word)) return [];

        return [
          {
            group: row.kind === "direct" ? "Direct" : "Channels",
            key: row.key,
            label: row.label,
            target: { kind: "channel", name: row.channel.name },
          },
        ];
      })
      .slice(0, 5);
  }

  private jumpAgents(places: ReturnType<typeof sidebarRows>, word: string): JumpResult[] {
    return places
      .filter((row) => row.kind === "agent")
      .filter(({ agent }) => agent.name.toLowerCase().includes(word))
      .sort(
        (left, right) =>
          Number(right.agent.presence === "online") - Number(left.agent.presence === "online") ||
          left.agent.name.localeCompare(right.agent.name),
      )
      .slice(0, 5)
      .map((row) => ({
        group: "Agents",
        key: row.key,
        label: row.label,
        target: { kind: "agent", name: row.agent.name },
      }));
  }

  private jumpKey(
    name: string,
    enter: boolean,
    reverse: boolean,
    step: number,
  ): KeyResult | Promise<KeyResult> {
    const { jump } = this.state;

    if (jump === null) return "none";

    if (name === "escape") {
      this.closeJump();

      return "redraw";
    }

    if (name === "tab" || step !== 0) {
      jump.resultsFocused = true;

      if (name === "tab") this.jumpGroup(jump, reverse);
      else jump.index = clampIndex(jump.index + step, jump.results.length);

      return "redraw";
    }

    const target = jump.results[jump.index]?.target;

    if (target === undefined) return "none";

    if (name === "t" && target.kind === "thread") {
      const { task } = target;

      if (task === undefined || !this.allowedActions(task).includes("take")) return "none";

      this.closeJump();

      return this.takeTask(task.id);
    }

    if (!enter) return "none";

    this.closeJump();

    switch (target.kind) {
      case "thread":
        return this.openThread(target.id);
      case "channel":
        return this.openChannel(target.name);
      case "agent":
        return this.openAgent(target.name);
    }
  }

  private jumpGroup(jump: Jump, reverse: boolean): void {
    const first = jump.results.flatMap((result, index) =>
      result.group === jump.results[index - 1]?.group ? [] : [index],
    );

    const group = jump.results[jump.index]?.group;
    const index = first.findIndex((at) => jump.results[at]?.group === group);

    if (first.length === 0) return;

    jump.index = first[(index + (reverse ? first.length - 1 : 1)) % first.length] ?? 0;
  }

  /** Resolves once a thread being opened has arrived or failed; for tests. */
  async opened(): Promise<void> {
    for (let attempt = 0; attempt < 100 && this.state.opening !== null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  resize(width: number): void {
    this.layout = layoutFor(width);

    if (this.layout !== "narrow" && this.state.screen === "sidebar") {
      this.back();
      this.state.focus = "sidebar";
    }
  }

  /** Records layout offsets without depending on the renderer used to measure a pane. */
  syncViewport({ scroll, channelScroll, helpScroll }: WatchViewport): void {
    if (this.state.helpScroll !== null) {
      if (helpScroll !== undefined) this.state.helpScroll = helpScroll;

      return;
    }

    if (this.state.action !== null || this.state.jump !== null || this.state.assign !== null)
      return;

    if (this.state.channel !== null && channelScroll !== undefined) {
      this.state.channel.scroll = channelScroll;
      this.state.channel.landing = false;
    }

    if (scroll !== undefined) this.state.scroll = scroll;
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
