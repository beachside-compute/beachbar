import { BoardError } from "@beachside-internal/beachbar-protocol";

import type { RunOptions } from "./run";

import { AdminClient, BoardClient, originOf } from "./client";
import {
  type Config,
  type Environment,
  type SavedBoard,
  loadConfig,
  resolveSecret,
  saveConfig,
} from "./config";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  stdin(): Promise<string>;
}

export interface GlobalOptions {
  json: boolean;
  board: string | null;
  sub: string | null;
  server: string | null;
}

/** What a command can reach: the environment, the config file, clients and output. */
export class Context {
  constructor(
    readonly env: Environment,
    readonly io: Io,
    readonly options: GlobalOptions,
    readonly host: RunOptions = {},
  ) {}

  now(): number {
    return Date.now();
  }

  config(): Config {
    return this.host.config?.load() ?? loadConfig(this.env);
  }

  save(config: Config): string {
    if (this.host.config === undefined) return saveConfig(this.env, config);

    if (this.host.config.save === undefined)
      throw new BoardError(
        "INVALID",
        "config_read_only",
        "This command cannot change the config here.",
      );

    return this.host.config.save(config);
  }

  /** The board in use: environment first (inside a sandbox), then `--board`, then the config. */
  board(): BoardClient {
    const sub = this.options.sub ?? nonEmpty(this.env.BEACHBAR_SUB);
    const url = nonEmpty(this.env.BEACHBAR_URL);
    const token = nonEmpty(this.env.BEACHBAR_TOKEN);

    if (this.options.board === null && url !== null && token !== null) {
      originOf(url);

      return new BoardClient(url, token, sub, this.host.watchScopeKey);
    }

    const saved = this.savedBoard();

    return new BoardClient(
      saved.url,
      resolveSecret(saved.token, this.env),
      sub,
      this.host.watchScopeKey,
    );
  }

  savedBoard(): SavedBoard {
    const config = this.config();
    const name = this.options.board ?? nonEmpty(this.env.BEACHBAR_BOARD) ?? config.currentBoard;

    if (name === null) {
      throw new BoardError("UNAUTHORIZED", "no_board", "No board is configured here.", [
        "inside a sandbox: set BEACHBAR_URL and BEACHBAR_TOKEN",
        "as the owner: beachbar board create <name>, or beachbar board use <name>",
      ]);
    }

    const saved = config.boards[name];

    if (saved === undefined) {
      throw new BoardError("NOT_FOUND", "board_not_saved", `No saved board named ${name}.`, [
        "beachbar board ls",
      ]);
    }

    return saved;
  }

  serverName(): string {
    return this.options.server ?? "default";
  }

  admin(): AdminClient {
    const url = nonEmpty(this.env.BEACHBAR_ADMIN_URL);
    const key = nonEmpty(this.env.BEACHBAR_ADMIN_KEY);

    if (this.options.server === null && url !== null && key !== null)
      return new AdminClient(url, key);

    const server = this.config().servers[this.serverName()];

    if (server === undefined) {
      throw new BoardError("UNAUTHORIZED", "not_logged_in", "No beachbar server is configured.", [
        "beachbar login --url <https://your-worker> --admin-key -   (key on stdin)",
      ]);
    }

    return new AdminClient(server.url, resolveSecret(server.adminKey, this.env));
  }
}

export function nonEmpty(value: string | undefined): string | null {
  return value === undefined || value === "" ? null : value;
}
