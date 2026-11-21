import type {
  Agent,
  BoardEvent,
  Channel,
  Inbox,
  Status,
  Task,
  Thread,
  ThreadSummary,
} from "@beachside-internal/beachbar-protocol";

import {
  type Snapshot,
  type WatchState,
  addActivity,
  initialState,
  pingCount,
  rows,
  seedActivity,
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
  inbox(peek: boolean, waitSeconds: number): Promise<Inbox>;
  thread(id: number): Promise<Thread>;
}

/** What the terminal tab shows for the watch. */
export interface TabStatus {
  state: ProgramState;
  message: string;
}

export type KeyResult = "redraw" | "quit" | "none";

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * The watch's state and behaviour, apart from the terminal: it loads the board, takes keys and
 * live events, and renders frames. It never advances the viewer's inbox, so watching from inside
 * a sandbox does not take mentions away from the agent there.
 */
export class WatchController {
  state: WatchState = initialState();

  /** Where the board screen was scrolled, restored when the viewer comes back to it. */
  private boardScroll = 0;

  constructor(
    private readonly source: WatchSource,
    private readonly now: () => number = Date.now,
  ) {}

  async load(): Promise<void> {
    try {
      const [status, open, taken, agents, channels, threads, inbox] = await Promise.all([
        this.source.status(),
        this.source.tasks("open", null),
        this.source.tasks("taken", null),
        this.source.agents(),
        this.source.channels(),
        this.source.threads(null, 20),
        this.source.inbox(true, 0),
      ]);

      const snapshot: Snapshot = {
        status,
        tasks: [...open, ...taken],
        agents,
        channels,
        threads,
        pending: inbox.events,
      };

      const first = this.state.snapshot === null;

      this.state.snapshot = snapshot;
      this.state.error = null;

      if (first) this.state.activity = seedActivity(threads);

      if (this.state.screen === "thread" && this.state.thread !== null) {
        this.state.thread = await this.source.thread(this.state.thread.root.id);
      }
    } catch (cause) {
      this.state.error = message(cause);
    }
  }

  /** Live events from the board: they join the activity list, then the board is read again. */
  async events(events: BoardEvent[]): Promise<void> {
    this.state.activity = addActivity(this.state.activity, events);
    await this.load();
  }

  connection(connection: WatchState["connection"]): void {
    this.state.connection = connection;
  }

  /** Handles one key by its name, as OpenTUI reports it (`up`, `return`, `escape`, `j`, ...). */
  async key(name: string, ctrl = false): Promise<KeyResult> {
    if (name === "q" || (ctrl && name === "c")) return "quit";

    const screen = this.state.screen;

    if (name === "escape" || name === "backspace") {
      if (screen === "board") return "none";

      this.state.screen = "board";
      this.state.thread = null;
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

    if (up || down) {
      const next = this.state.selected + (up ? -1 : 1);

      this.state.selected = Math.max(0, Math.min(selectable.length - 1, next));

      return "redraw";
    }

    if (name === "return" || name === "enter") {
      const row = selectable[this.state.selected];

      if (row === undefined || row.target === null) return "none";

      if (row.section === "pings") this.state.cleared.add(row.key);

      await this.open(row.target);

      return "redraw";
    }

    return "none";
  }

  private leaveBoard(): void {
    if (this.state.screen === "board") this.boardScroll = this.state.scroll;
  }

  private async open(id: number): Promise<void> {
    this.leaveBoard();
    this.state.screen = "thread";
    this.state.thread = null;
    this.state.scroll = 0;

    try {
      this.state.thread = await this.source.thread(id);
    } catch (cause) {
      this.state.screen = "board";
      this.state.scroll = this.boardScroll;
      this.state.error = message(cause);
    }

    // The ping list shrank when one was opened; keep the cursor on a real row.
    this.state.selected = Math.max(
      0,
      Math.min(this.state.selected, rows(this.state, this.now()).length - 1),
    );
  }

  frame(width: number, height: number): Frame {
    const frame = render(this.state, this.now(), width, height);

    this.state.scroll = frame.scroll;

    return frame;
  }

  /** What the tab should say: blocked while pings wait, idle otherwise. */
  tabStatus(): TabStatus {
    const snapshot = this.state.snapshot;

    if (snapshot === null) {
      return this.state.error === null
        ? { state: "working", message: "connecting to the board" }
        : { state: "error", message: this.state.error };
    }

    if (this.state.connection === "reconnecting") {
      return { state: "error", message: `${snapshot.status.board.name}: reconnecting` };
    }

    const count = pingCount(this.state, this.now());
    const board = snapshot.status.board.name;

    if (count > 0)
      return { state: "blocked", message: `${board}: ${count} ping${count === 1 ? "" : "s"}` };

    return {
      state: "idle",
      message: `${board}: ${snapshot.status.openTasks} open task${snapshot.status.openTasks === 1 ? "" : "s"}`,
    };
  }
}
