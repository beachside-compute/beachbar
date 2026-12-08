/**
 * The beachbar library: the typed board and admin clients, the owner's saved config, and the CLI
 * itself, for programs that drive a board without spawning the `beachbar` binary.
 *
 * The API is 0.x: it can change in a minor release until 1.0.
 */
import { BoardClient, originOf } from "./client";
import { type Environment, type SavedBoard, loadConfig, resolveSecret } from "./config";
import { Context, nonEmpty } from "./context";

export { AdminClient, BoardClient, Subscription, boardUrl, originOf } from "./client";

export type { PostInput, SettingsPatch, WaitOptions } from "./client";

export { configPath, loadConfig, resolveSecret } from "./config";

export type { Config, Environment, SavedBoard, Server } from "./config";

export type { Io } from "./context";

export { run } from "./run";

export type { RunOptions } from "./run";

export { type McpSetup, mcpSetup, mcpText } from "./mcp-setup";

/** Under Node, starts the CLI again with `--experimental-ffi` for the interactive tui. */
export { relaunchForFfi } from "./watch/run";

export { VERSION } from "./version";

export {
  BoardError,
  type ErrorCode,
  ROLES,
  type Role,
  type MintedToken,
  type TokenInfo,
  type Status,
  type Task,
  type Message,
  type BoardEvent,
  type BoardInfo,
  type CreatedBoard,
  TOKEN_PREFIX,
} from "@beachside-internal/beachbar-protocol";

/** A board the owner saved with `beachbar board create` or `beachbar board use`. */
export interface OpenedBoard {
  /** The name it is saved under. */
  name: string;
  saved: SavedBoard;
  /** A client with the saved (owner) token. */
  client: BoardClient;
}

const silent = { out: () => {}, err: () => {}, stdin: async () => "" };

/**
 * Opens a board from the owner's config by name, or the current board when `name` is null. Throws
 * `BoardError` with reason `no_board` or `board_not_saved` when there is none.
 */
export function openSavedBoard(
  env: Environment,
  name: string | null = null,
  sub: string | null = null,
): OpenedBoard {
  const config = loadConfig(env);
  const chosen = name ?? nonEmpty(env.BEACHBAR_BOARD) ?? config.currentBoard;
  const context = new Context(env, silent, { json: true, board: chosen, sub, server: null });
  const saved = context.savedBoard();

  return {
    name: chosen ?? "",
    saved,
    client: new BoardClient(saved.url, resolveSecret(saved.token, env), sub),
  };
}

/**
 * The board an agent reaches from its environment: `BEACHBAR_URL` and `BEACHBAR_TOKEN` (and
 * `BEACHBAR_SUB`), as `create --board` sets them in a sandbox. Null when either is missing.
 */
export function boardFromEnv(env: Environment): BoardClient | null {
  const url = nonEmpty(env.BEACHBAR_URL);
  const token = nonEmpty(env.BEACHBAR_TOKEN);

  if (url === null || token === null) return null;

  originOf(url);

  return new BoardClient(url, token, nonEmpty(env.BEACHBAR_SUB));
}
