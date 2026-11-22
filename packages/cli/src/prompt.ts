import { homedir } from "node:os";
import { join } from "node:path";

import { BoardError } from "@beachside-internal/beachbar-protocol";

import type { Environment } from "./config";
import { nonEmpty } from "./context";
import { defaultRexInit } from "./integrations";

/** Questions are asked only in a terminal, never under --json or CI, and always on stderr. */
export function interactive(env: Environment, json: boolean): boolean {
  return (
    !json &&
    process.stdin.isTTY === true &&
    process.stderr.isTTY === true &&
    nonEmpty(env.CI) === null
  );
}

function cancelled(): BoardError {
  return new BoardError("INVALID", "cancelled", "Cancelled; nothing was changed.");
}

/** Asks which init.lua the Rex server reads, offering Rex's default first. */
export async function askRexInit(env: Environment): Promise<string> {
  const clack = await import("@clack/prompts");
  const common = { input: process.stdin, output: process.stderr };
  const home = nonEmpty(env.HOME) ?? homedir();
  const preferred = defaultRexInit(env);
  const plain = join(home, ".config", "rex", "init.lua");

  const shown = (path: string) =>
    path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;

  const options = [
    { value: preferred, label: shown(preferred), hint: "Rex's default" },
    ...(plain === preferred ? [] : [{ value: plain, label: shown(plain) }]),
    { value: "", label: "Another file", hint: "the file REX_CONFIG names for your Rex server" },
  ];

  const picked = await clack.select({
    ...common,
    message: "Which init.lua does your Rex server read? (REX_CONFIG is not set)",
    options,
    initialValue: preferred,
  });

  if (clack.isCancel(picked)) throw cancelled();

  if (picked !== "") return picked;

  const typed = await clack.text({
    ...common,
    message: "Path to init.lua",
    placeholder: shown(preferred),
    validate: (value) => ((value ?? "").trim() === "" ? "Enter a path" : undefined),
  });

  if (clack.isCancel(typed)) throw cancelled();

  const path = typed.trim();

  return path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
}
