import { type Status, type Task, baseOf } from "@beachside-internal/beachbar-protocol";

export type TaskAction = "take" | "reply" | "done" | "release" | "reopen";

export function canManageCompleted(status: Status): boolean {
  return !status.board.archived && (status.me.role === "owner" || status.me.role === "lead");
}

export function canAddTask(status: Status): boolean {
  return (
    canManageCompleted(status) ||
    (!status.board.archived && status.me.role === "worker" && status.board.settings.workerTasks)
  );
}

export function canReply(status: Status): boolean {
  return !status.board.archived && status.me.role !== "observer";
}

export function taskActions(task: Task, status: Status): TaskAction[] {
  if (!canReply(status)) return [];

  if (task.state === "done") return canManageCompleted(status) ? ["reply", "reopen"] : ["reply"];

  const viewer = status.me.name;

  if (task.state === "taken" && task.holder === viewer) return ["reply", "done", "release"];

  const eligible =
    task.assignee === null || task.assignee === viewer || task.assignee === baseOf(viewer);

  return eligible && (task.state === "open" || task.stale) ? ["reply", "take"] : ["reply"];
}
