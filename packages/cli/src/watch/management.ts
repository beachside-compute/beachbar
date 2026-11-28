import type { Agent, Message, Status, Task } from "@beachside-internal/beachbar-protocol";
import { type TaskAction, canTake } from "../task-actions";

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

  if (task.state === "open") {
    return canTake(task, status) ? ["reply", "take", "assign"] : ["reply", "assign"];
  }

  if (task.state === "done") return ["reply", "reopen"];

  if (task.holder === status.me.name) return ["reply", "done", "release"];

  return canTake(task, status)
    ? ["reply", "reopen", "assign", "take"]
    : ["reply", "reopen", "assign"];
}

export function deletableMessage(
  message: Message | undefined,
  task: Task | null,
): message is Message {
  return message !== undefined && !message.deleted && message.id !== task?.id;
}

export function assignableAgents(agents: readonly Agent[], viewer: string): Agent[] {
  const rank = (agent: Agent) => (agent.name === viewer ? 0 : agent.presence === "online" ? 1 : 2);

  return agents
    .filter(({ role }) => role !== "observer")
    .sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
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

  if ("channel" in form) return `post:#${form.channel}`;

  return `${form.action}:#${form.id}`;
}

export type ActionPanel =
  | { kind: "menu"; title: string; choices: Choice[]; index: number }
  | { kind: "input"; form: Form };
