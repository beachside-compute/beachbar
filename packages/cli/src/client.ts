import { createHash } from "node:crypto";

import { z } from "zod";

import {
  Agent,
  BoardError,
  BoardEvent,
  BoardExport,
  BoardInfo,
  Channel,
  CreatedBoard,
  Envelope,
  type GuardSettingsPatch,
  IDEMPOTENCY_HEADER,
  Inbox,
  Message,
  MintedToken,
  PostResult,
  Settings,
  parseFrame,
  type SocketFrame,
  Status,
  SUB_HEADER,
  type SubscriptionMode,
  Task,
  Thread,
  ThreadSummary,
  TokenInfo,
  UsageReport,
  WS_PROTOCOL,
  WS_TOKEN_PREFIX,
} from "@beachside-internal/beachbar-protocol";

import { VERSION } from "./version";

type JsonValue = z.core.util.JSONType;

export interface RequestOptions {
  method: string;
  path: string;
  query?: URLSearchParams;
  body?: JsonValue;
  idempotent: boolean;
}

/** Network failures become retryable board errors with a hint. */
function networkError(url: string, cause: Error): BoardError {
  return new BoardError("UNAVAILABLE", "unreachable", `Cannot reach ${url}: ${cause.message}`, [
    "beachbar doctor",
  ]);
}

async function pause(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Plain HTTP JSON calls with the board's envelope, retrying safe requests on network errors. */
export class HttpClient {
  constructor(
    readonly baseUrl: string,
    private readonly secret: string,
    private readonly sub: string | null,
  ) {}

  async request(options: RequestOptions): Promise<JsonValue> {
    const query = options.query === undefined ? "" : `?${options.query.toString()}`;
    const url = `${this.baseUrl}${options.path}${query}`;

    const headers = new Headers({
      Authorization: `Bearer ${this.secret}`,
      "User-Agent": `beachbar-cli/${VERSION}`,
    });

    if (this.sub !== null) headers.set(SUB_HEADER, this.sub);

    if (options.body !== undefined) headers.set("Content-Type", "application/json");

    if (options.idempotent && options.method !== "GET") {
      headers.set(IDEMPOTENCY_HEADER, crypto.randomUUID());
    }

    const attempts = options.idempotent ? 3 : 1;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await pause(250 * 2 ** attempt);

      let response: Response;

      try {
        response = await fetch(url, {
          method: options.method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
      } catch (cause) {
        lastError = cause instanceof Error ? cause : new Error(String(cause));
        continue;
      }

      const text = await response.text();
      let parsed: z.ZodSafeParseResult<Envelope>;

      try {
        parsed = Envelope.safeParse(JSON.parse(text));
      } catch {
        throw new BoardError(
          "UNAVAILABLE",
          "bad_response",
          `${url} answered ${response.status} without a beachbar response. Is this a beachbar URL?`,
          ["beachbar doctor"],
        );
      }

      if (!parsed.success) {
        throw new BoardError(
          "UNAVAILABLE",
          "bad_response",
          `${url} answered in an unknown format.`,
        );
      }

      const envelope = parsed.data;

      if (!envelope.ok) {
        const error = envelope.error;

        throw new BoardError(error.code, error.reason, error.message, error.next, error.retryAt);
      }

      return envelope.data;
    }

    throw networkError(url, lastError ?? new Error("no response"));
  }
}

export interface WaitOptions {
  mode: SubscriptionMode;
  thread: number | null;
  once: boolean;
  peek: boolean;
  timeoutMs: number;
  /** Include owner-only live take refusals in an all-events subscription. */
  taskRefusals?: boolean;
}

/** A WebSocket subscription; the token travels in the subprotocol header, never in the URL. */
export class Subscription {
  private socket: WebSocket | null = null;

  constructor(
    private readonly url: string,
    private readonly secret: string,
  ) {}

  /**
   * Opens the socket and calls `onFrame` for each frame until it returns true, the socket closes
   * or the timeout passes. Resolves true when `onFrame` asked to stop.
   */
  async run(timeoutMs: number, onFrame: (frame: SocketFrame) => boolean): Promise<boolean> {
    const socket = new WebSocket(this.url, [WS_PROTOCOL, WS_TOKEN_PREFIX + this.secret]);

    this.socket = socket;

    return await new Promise<boolean>((resolve, reject) => {
      let settled = false;

      const finish = (stopped: boolean, error: BoardError | null): void => {
        if (settled) return;

        settled = true;
        clearTimeout(timer);
        clearInterval(keepalive);

        try {
          socket.close(1000);
        } catch {
          // Already closed.
        }

        if (error === null) resolve(stopped);
        else reject(error);
      };

      const timer = setTimeout(() => finish(false, null), timeoutMs);

      const keepalive = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      }, 30_000);

      socket.addEventListener("message", (event) => {
        const data = String(event.data);

        if (data === "pong") return;

        const frame = parseFrame(data);

        if (frame === null) return;

        if (frame.type === "closing") {
          finish(false, new BoardError("UNAUTHORIZED", "token_revoked", frame.reason));

          return;
        }

        if (onFrame(frame)) finish(true, null);
      });
      socket.addEventListener("error", () =>
        finish(
          false,
          new BoardError("UNAVAILABLE", "socket_failed", `WebSocket to ${this.url} failed.`, [
            "beachbar doctor",
          ]),
        ),
      );
      socket.addEventListener("close", (event) => {
        if (event.code === 4001) {
          finish(false, new BoardError("UNAUTHORIZED", "token_revoked", "The token was revoked."));
        } else if (event.code === 1000 || event.code === 1005) {
          finish(false, null);
        } else {
          finish(
            false,
            new BoardError(
              "UNAVAILABLE",
              "socket_closed",
              `The board closed the connection (code ${event.code}).`,
              ["run the command again"],
            ),
          );
        }
      });
    });
  }

  close(): void {
    this.socket?.close(1000);
  }
}

/** A settings change; null leaves a value as it is. */
export type SettingsPatch = {
  staleMinutes: number | null;
  workerTasks: boolean | null;
  guard: GuardSettingsPatch | null;
};

export interface PostInput {
  channel: string | null;
  replyTo: number | null;
  /** Refuse the reply when someone else wrote in the thread after this message. */
  after?: number | null;
  kind: "note" | "result" | "handoff";
  body: string;
}

/** Everything an agent or owner token can do on one board. */
export class BoardClient {
  private readonly http: HttpClient;

  constructor(
    readonly url: string,
    private readonly token: string,
    readonly sub: string | null,
    /** Who is watching, when the token changes from run to run; see `RunOptions.watchScopeKey`. */
    private readonly scopeKey: string | null = null,
  ) {
    this.http = new HttpClient(url.replace(/\/+$/, ""), token, sub);
  }

  /** A local tui can be reused only with the same board and credentials (or watcher). */
  watchScope(): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          this.url.replace(/\/+$/, ""),
          this.scopeKey === null ? this.token : `key:${this.scopeKey}`,
          this.sub,
        ]),
      )
      .digest("hex");
  }

  private async get(path: string, query?: URLSearchParams): Promise<JsonValue> {
    return await this.http.request({ method: "GET", path, query, idempotent: true });
  }

  private async send(
    method: string,
    path: string,
    body: JsonValue,
    idempotent = false,
  ): Promise<JsonValue> {
    return await this.http.request({ method, path, body, idempotent });
  }

  async status(): Promise<Status> {
    return Status.parse(await this.get("/status"));
  }

  async setStatus(text: string | null): Promise<Status> {
    return Status.parse(await this.send("POST", "/status", { text }));
  }

  async inbox(peek: boolean, waitSeconds: number, limit?: number): Promise<Inbox> {
    const query = new URLSearchParams({ peek: peek ? "1" : "0", wait: String(waitSeconds) });

    if (limit !== undefined) query.set("limit", String(limit));

    return Inbox.parse(await this.get("/inbox", query));
  }

  async thread(id: number): Promise<Thread> {
    return Thread.parse(await this.get("/messages", new URLSearchParams({ thread: String(id) })));
  }

  async threads(channel: string | null, limit: number): Promise<ThreadSummary[]> {
    const query = new URLSearchParams({ limit: String(limit) });

    if (channel !== null) query.set("channel", channel);

    return z.array(ThreadSummary).parse(await this.get("/messages", query));
  }

  async agentMessages(author: string, before: number | null, limit: number): Promise<Message[]> {
    const query = new URLSearchParams({ author, limit: String(limit) });

    if (before !== null) query.set("before", String(before));

    return z.array(Message).parse(await this.get("/agent-messages", query));
  }

  recentAgentMessages(author: string, limit: number): Promise<Message[]> {
    return this.agentMessages(author, null, limit);
  }

  async search(words: string, limit: number): Promise<Message[]> {
    const query = new URLSearchParams({ q: words, limit: String(limit) });

    return z.array(Message).parse(await this.get("/search", query));
  }

  async post(input: PostInput): Promise<PostResult> {
    return PostResult.parse(
      await this.send(
        "POST",
        "/messages",
        {
          channel: input.channel,
          replyTo: input.replyTo,
          ...(input.after != null && { after: input.after }),
          kind: input.kind,
          body: input.body,
        },
        true,
      ),
    );
  }

  async dm(to: string, body: string): Promise<PostResult> {
    return PostResult.parse(await this.send("POST", "/dm", { to, body }, true));
  }

  async deleteMessage(id: number): Promise<Message> {
    return Message.parse(
      await this.http.request({ method: "DELETE", path: `/messages/${id}`, idempotent: false }),
    );
  }

  async tasks(state: string, channel: string | null): Promise<Task[]> {
    const query = new URLSearchParams({ state, limit: "100" });

    if (channel !== null) query.set("channel", channel);

    return z.array(Task).parse(await this.get("/tasks", query));
  }

  async addTask(
    channel: string | null,
    body: string,
    assignee: string | null,
  ): Promise<PostResult> {
    return PostResult.parse(await this.send("POST", "/tasks", { channel, body, assignee }, true));
  }

  async take(id: number | null, channel: string | null): Promise<Task> {
    return Task.parse(await this.send("POST", "/tasks/take", { id, channel }));
  }

  async done(id: number, note: string): Promise<Task> {
    return Task.parse(await this.send("POST", `/tasks/${id}/done`, { note }));
  }

  async release(id: number, note: string): Promise<Task> {
    return Task.parse(await this.send("POST", `/tasks/${id}/release`, { note }));
  }

  async assign(id: number, agent: string | null): Promise<Task> {
    return Task.parse(await this.send("POST", `/tasks/${id}/assign`, { agent }));
  }

  async reopen(id: number): Promise<Task> {
    return Task.parse(await this.send("POST", `/tasks/${id}/reopen`, {}));
  }

  async agents(): Promise<Agent[]> {
    return z.array(Agent).parse(await this.get("/agents"));
  }

  async channels(): Promise<Channel[]> {
    return z.array(Channel).parse(await this.get("/channels"));
  }

  async createChannel(name: string, isPrivate: boolean, members: string[]): Promise<Channel> {
    return Channel.parse(
      await this.send("POST", "/channels", { name, private: isPrivate, members }),
    );
  }

  async grant(name: string, agent: string): Promise<Channel> {
    return Channel.parse(
      await this.send("POST", `/channels/${encodeURIComponent(name)}/members`, { agent }),
    );
  }

  async revokeMember(name: string, agent: string): Promise<Channel> {
    return Channel.parse(
      await this.http.request({
        method: "DELETE",
        path: `/channels/${encodeURIComponent(name)}/members/${encodeURIComponent(agent)}`,
        idempotent: false,
      }),
    );
  }

  async mint(agent: string, role: string, ttlSeconds: number | null): Promise<MintedToken> {
    return MintedToken.parse(await this.send("POST", "/tokens", { agent, role, ttlSeconds }));
  }

  async tokens(): Promise<TokenInfo[]> {
    return z.array(TokenInfo).parse(await this.get("/tokens"));
  }

  async renew(id: string, ttlSeconds: number | null): Promise<TokenInfo> {
    return TokenInfo.parse(await this.send("POST", `/tokens/${id}/renew`, { ttlSeconds }));
  }

  async revoke(id: string): Promise<TokenInfo> {
    return TokenInfo.parse(
      await this.http.request({ method: "DELETE", path: `/tokens/${id}`, idempotent: false }),
    );
  }

  async settings(): Promise<Settings> {
    return Settings.parse(await this.get("/settings"));
  }

  async updateSettings(patch: SettingsPatch): Promise<Settings> {
    return Settings.parse(await this.send("PATCH", "/settings", patch));
  }

  async exportBoard(): Promise<BoardExport> {
    return BoardExport.parse(await this.get("/export"));
  }

  subscription(options: WaitOptions): Subscription {
    const query = new URLSearchParams({ mode: options.mode });

    if (options.thread !== null) query.set("thread", String(options.thread));

    if (options.once) query.set("once", "1");

    if (options.peek) query.set("peek", "1");

    if (options.mode === "all" && options.taskRefusals) query.set("taskRefusals", "1");

    if (this.sub !== null) query.set("sub", this.sub);

    const wsUrl = this.url.replace(/^http/, "ws").replace(/\/+$/, "");

    return new Subscription(`${wsUrl}/ws?${query.toString()}`, this.token);
  }

  /** Blocks until events arrive for the subscription, or the timeout passes (empty list). */
  async wait(options: WaitOptions): Promise<BoardEvent[]> {
    let events: BoardEvent[] = [];

    await this.subscription(options).run(options.timeoutMs, (frame) => {
      if (frame.type !== "events") return false;

      events = frame.events;

      return true;
    });

    return events;
  }
}

/** Board management and reporting with the selected server's admin key. */
export class AdminClient {
  private readonly http: HttpClient;

  constructor(
    readonly origin: string,
    adminKey: string,
  ) {
    this.http = new HttpClient(`${origin.replace(/\/+$/, "")}/v1`, adminKey, null);
  }

  async list(): Promise<BoardInfo[]> {
    return z
      .array(BoardInfo)
      .parse(await this.http.request({ method: "GET", path: "/boards", idempotent: true }));
  }

  async usage(): Promise<UsageReport> {
    return UsageReport.parse(
      await this.http.request({ method: "GET", path: "/usage", idempotent: true }),
    );
  }

  async create(name: string, owner: string): Promise<CreatedBoard> {
    return CreatedBoard.parse(
      await this.http.request({
        method: "POST",
        path: "/boards",
        body: { name, owner },
        idempotent: false,
      }),
    );
  }

  async show(key: string): Promise<BoardInfo> {
    return BoardInfo.parse(
      await this.http.request({
        method: "GET",
        path: `/boards/${encodeURIComponent(key)}`,
        idempotent: true,
      }),
    );
  }

  async archive(key: string): Promise<BoardInfo> {
    return BoardInfo.parse(
      await this.http.request({
        method: "POST",
        path: `/boards/${encodeURIComponent(key)}/archive`,
        idempotent: false,
      }),
    );
  }

  async remove(key: string): Promise<void> {
    await this.http.request({
      method: "DELETE",
      path: `/boards/${encodeURIComponent(key)}`,
      idempotent: false,
    });
  }
}

export function boardUrl(origin: string, id: string): string {
  return `${origin.replace(/\/+$/, "")}/v1/b/${id}`;
}

export function originOf(url: string): string {
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new BoardError("INVALID", "bad_url", `${url} is not an http(s) URL.`, [
      "check BEACHBAR_URL or the URL you passed",
    ]);
  }

  return new URL(url).origin;
}
