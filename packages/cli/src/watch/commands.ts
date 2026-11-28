import type { OwnerAction } from "./management";
import type { TaskFilter } from "./model";

export type WatchCommand =
  | {
      kind:
        | "open"
        | "back"
        | "escape"
        | "help"
        | "refresh"
        | "jump"
        | "sidebar"
        | "pings"
        | "tasks"
        | "agents"
        | "channels"
        | "create-channel"
        | "compose"
        | "compose-task"
        | "toggle-composer"
        | "reply"
        | "task-menu"
        | "delete-message"
        | "direct-message"
        | "dismiss-ping"
        | "next-pending";
    }
  | { kind: "move"; step: number }
  | { kind: "focus"; reverse: boolean }
  | { kind: "cycle-channel"; step: -1 | 1 }
  | { kind: "filter"; filter?: TaskFilter; step?: -1 | 1 }
  | { kind: "task-action"; action: OwnerAction };

export type OverlayAction =
  | { kind: "jump"; key: string }
  | { kind: "task"; action: OwnerAction; id: number }
  | { kind: "assignee"; name: string | null };

const KEYS = new Map<string, WatchCommand>([
  ["return", { kind: "open" }],
  ["enter", { kind: "open" }],
  ["escape", { kind: "escape" }],
  ["backspace", { kind: "back" }],
  ["?", { kind: "help" }],
  ["f5", { kind: "refresh" }],
  ["/", { kind: "jump" }],
  ["h", { kind: "sidebar" }],
  ["p", { kind: "pings" }],
  ["T", { kind: "tasks" }],
  ["a", { kind: "agents" }],
  ["c", { kind: "channels" }],
  ["[", { kind: "cycle-channel", step: -1 }],
  ["]", { kind: "cycle-channel", step: 1 }],
  ["f", { kind: "filter" }],
  ["left", { kind: "filter", step: -1 }],
  ["right", { kind: "filter", step: 1 }],
  ["1", { kind: "filter", filter: "active" }],
  ["2", { kind: "filter", filter: "done" }],
  ["3", { kind: "filter", filter: "all" }],
  ["C", { kind: "create-channel" }],
  ["n", { kind: "compose" }],
  ["N", { kind: "compose-task" }],
  ["r", { kind: "reply" }],
  ["m", { kind: "task-menu" }],
  ["t", { kind: "task-action", action: "take" }],
  ["o", { kind: "task-action", action: "reopen" }],
  ["A", { kind: "task-action", action: "assign" }],
  ["x", { kind: "dismiss-ping" }],
  ["space", { kind: "next-pending" }],
]);

export function commandForKey(
  name: string,
  ctrl: boolean,
  shift: boolean,
  step: number,
): WatchCommand | undefined {
  if (ctrl && name === "r") return { kind: "refresh" };

  if (ctrl && name === "k") return { kind: "jump" };

  if (name === "tab") return { kind: "focus", reverse: shift };

  if (step !== 0) return { kind: "move", step };

  return KEYS.get(name);
}
