import type { Status, Task } from "@beachside-internal/beachbar-protocol";
import type { TaskAction } from "../task-actions";

export type OwnerAction = TaskAction | "assign";

export const TASK_LABELS: Record<OwnerAction, string> = {
  reply: "Reply",
  take: "Take task",
  done: "Mark done",
  release: "Release task",
  reopen: "Reopen task",
  assign: "Reassign task",
};

export function writable(status: Status | undefined): boolean {
  return status?.me.role === "owner" && !status.board.archived;
}

export function ownerActions(task: Task, status: Status): OwnerAction[] {
  if (!writable(status)) return [];

  if (task.state === "open") return ["reply", "take", "assign"];

  if (task.state === "done") return ["reply", "reopen"];

  if (task.holder === status.me.name) return ["reply", "done", "release"];

  return task.stale ? ["reply", "reopen", "assign", "take"] : ["reply", "reopen", "assign"];
}

export interface Choice {
  action: OwnerAction;
  id: number;
  label: string;
}

export type Form =
  | { action: "post" | "new"; title: string; channel: string }
  | { action: "dm"; title: string; channel: string; recipient: string }
  | { action: "createChannel"; title: string }
  | { action: "reply" | "done" | "release"; id: number; title: string };

export function draftKey(form: Form): string {
  if (form.action === "createChannel") return "new-channel";

  if ("channel" in form) return `${form.action === "new" ? "task" : "post"}:#${form.channel}`;

  return `${form.action}:#${form.id}`;
}

export type ActionPanel =
  | { kind: "menu"; title: string; choices: Choice[]; index: number }
  | { kind: "input"; form: Form };
