import {
  type Agent,
  type BoardEvent,
  BoardError,
  type Channel,
  type Inbox,
  type Status,
  type Task,
  type Thread,
  type ThreadSummary,
} from "@beachside-internal/beachbar-protocol";

import {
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
import { type Frame, render } from "./view";

/** The reads the watch needs. `BoardClient` has them all. */
export interface WatchSource {
  status(): Promise<Status>;
  tasks(state: string, channel: string | null): Promise<Task[]>;
  agents(): Promise<Agent[]>;
  channels(): Promise<Channel[]>;
  threads(channel: string | null, limit: number): Promise<ThreadSummary[]>;
  inbox(peek: boolean, waitSeconds: number, limit?: number): Promise<Inbox>;
  thread(id: number): Promise<Thread>;
}

/** What the terminal tab shows for the watch. */
export interface TabStatus {
  state: ProgramState;
  message: string;
  /** The board's id, so two watches in one Rex session keep separate records. */
  board?: string;
}

export type KeyResult = "redraw" | "quit" | "none";

export interface ControllerOptions {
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

/**
 * The watch's state and behaviour, apart from the terminal: it loads the board, takes keys and
 * live events, and renders frames. It never advances the viewer's inbox, so watching from inside
 * a sandbox does not take mentions away from the agent there.
 */
export class WatchController {
  state: WatchState = initialState();

  /** Called after a load the controller started itself, such as one after live events. */
  onChange: () => void = () => {};

  /** Where the board screen was scrolled, restored when the viewer comes back to it. */
  private boardScroll = 0;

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

    const shown = this.state.thread;

    if (this.state.screen === "thread" && shown !== null) {
      const id = shown.root.id;

      try {
        const fresh = await this.source.thread(id);

        // The viewer may have left or opened another thread while this one loaded.
        if (this.state.screen === "thread" && this.state.thread?.root.id === id) {
          this.state.thread = fresh;
        }
      } catch (cause) {
        if (refused(cause)) this.signOut(message(cause));
        else this.state.error = message(cause);
      }
    }
  }

  /** The token was refused: the watch stops reading and says how to recover. */
  signOut(reason: string): void {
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
    if (name === "q" || (ctrl && name === "c")) return "quit";

    const screen = this.state.screen;

    if (name === "escape" || name === "backspace") {
      if (screen === "board") return "none";

      this.state.screen = "board";
      this.state.thread = null;
      this.state.opening = null;
      this.state.scroll = this.boardScroll;

      return "redraw";
    }

    if (name === "a" || name === "c") {
      this.leaveBoard();
      this.state.screen = name === "a" ? "agents" : "channels";
      this.state.scroll = 0;

      return "redraw";
    }

    if (name === "r") {
      await this.load();

      return "redraw";
    }

    const up = name === "up" || name === "k";
    const down = name === "down" || name === "j";

    if (screen !== "board") {
      if (up) this.state.scroll = Math.max(0, this.state.scroll - 1);

      if (down) this.state.scroll += 1;

      if (name === "pageup") this.state.scroll = Math.max(0, this.state.scroll - 10);

      if (name === "pagedown") this.state.scroll += 10;

      return up || down || name === "pageup" || name === "pagedown" ? "redraw" : "none";
    }

    const selectable = rows(this.state, this.now());
    const index = selectedIndex(this.state, selectable);

    if (up || down) {
      const next = Math.max(0, Math.min(selectable.length - 1, index + (up ? -1 : 1)));

      this.select(selectable[next]?.key ?? null, next);

      return "redraw";
    }

    const row = selectable[index];

    if (row === undefined) return "none";

    // `x` dismisses a ping; Enter on a ping with nothing to open does the same.
    const enter = name === "return" || name === "enter";

    if (row.section === "pings" && (name === "x" || (row.target === null && enter))) {
      this.state.cleared.add(row.key);

      return "redraw";
    }

    if (enter && row.target !== null) {
      if (row.section === "pings") this.state.cleared.add(row.key);

      return this.open(row.target);
    }

    return "none";
  }

  private select(key: string | null, index: number): void {
    this.state.selected = key;
    this.state.selectedIndex = Math.max(0, index);
  }

  private leaveBoard(): void {
    if (this.state.screen === "board") this.boardScroll = this.state.scroll;
  }

  /** Shows the thread screen at once, loading, and fills it in when the thread arrives. */
  private open(id: number): KeyResult {
    this.leaveBoard();
    this.state.screen = "thread";
    this.state.thread = null;
    this.state.opening = id;
    this.state.scroll = 0;

    void this.source.thread(id).then(
      (thread) => {
        if (this.state.screen !== "thread" || this.state.opening !== id) return;

        this.state.thread = thread;
        this.state.opening = null;
        this.onChange();
      },
      (cause: unknown) => {
        if (this.state.opening !== id) return;

        this.state.opening = null;

        if (refused(cause)) {
          this.signOut(message(cause));
        } else {
          this.state.screen = "board";
          this.state.scroll = this.boardScroll;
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
    const frame = render(this.state, this.now(), width, height);

    this.state.scroll = frame.scroll;

    if (this.state.screen === "board") {
      const selection = frame.selection;

      this.state.anchor = selection === null ? null : { key: selection.key, line: selection.line };

      if (selection !== null) this.select(selection.key, selection.index);
    }

    return frame;
  }

  /** What the tab should say: blocked while pings wait, idle otherwise. */
  tabStatus(): TabStatus {
    const snapshot = this.state.snapshot;

    if (this.signedOut) {
      return { state: "error", message: "beachbar: token refused, renew it and restart" };
    }

    if (snapshot === null) {
      return this.state.error === null
        ? { state: "working", message: "connecting to the board" }
        : { state: "error", message: this.state.error };
    }

    const id = snapshot.status.board.id;

    if (this.state.connection === "reconnecting") {
      return { state: "error", message: `${snapshot.status.board.name}: reconnecting`, board: id };
    }

    const count = pingCount(this.state, this.now());
    const board = snapshot.status.board.name;

    if (count > 0 || snapshot.more) {
      const plural = count === 1 && !snapshot.more ? "" : "s";

      return {
        state: "blocked",
        message: `${board}: ${pingLabel(snapshot, count)} ping${plural}`,
        board: id,
      };
    }

    return {
      board: id,
      state: "idle",
      message: `${board}: ${snapshot.status.openTasks} open task${snapshot.status.openTasks === 1 ? "" : "s"}`,
    };
  }
}
