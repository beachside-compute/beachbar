import type { TaskAction } from "../task-actions";

type ManagementAction = Exclude<TaskAction, "take" | "reply">;

export const TASK_LABELS: Record<ManagementAction, string> = {
  done: "Mark done",
  release: "Release task",
  reopen: "Reopen task",
};

export interface Choice {
  action: ManagementAction;
  id: number;
  label: string;
}

export type Form =
  | { action: "new"; title: string }
  | { action: "reply" | "done" | "release"; id: number; title: string };

export type ActionPanel =
  | { kind: "menu"; title: string; choices: Choice[]; index: number }
  | { kind: "input"; form: Form };
