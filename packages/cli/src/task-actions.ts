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

export function canTake(task: Task, status: Status): boolean {
  const viewer = status.me.name;

  const eligible =
    task.assignee === null || task.assignee === viewer || task.assignee === baseOf(viewer);

  return (
    canReply(status) &&
    eligible &&
    (task.state === "open" || (task.state === "taken" && task.stale && task.holder !== viewer))
  );
}

export function taskActions(task: Task, status: Status): TaskAction[] {
  if (!canReply(status)) return [];

  if (task.state === "done") return canManageCompleted(status) ? ["reply", "reopen"] : ["reply"];

  const viewer = status.me.name;

  if (task.state === "taken" && task.holder === viewer) return ["reply", "done", "release"];

  return canTake(task, status) ? ["reply", "take"] : ["reply"];
}
