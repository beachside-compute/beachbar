import { z } from "zod";

export const ERROR_CODES = [
  "INVALID",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "UNAVAILABLE",
  "INTERNAL",
] as const;

export const ErrorCode = z.enum(ERROR_CODES);

export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorBody = z.object({
  code: ErrorCode,
  /** Stable machine string, for example `task_taken` or `not_holder`. */
  reason: z.string(),
  message: z.string(),
  next: z.array(z.string()),
  retryAt: z.int().nonnegative().optional(),
});

export type ErrorBody = z.infer<typeof ErrorBody>;

export const HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  INVALID: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

/** An error a caller can act on. The message is safe to show to an agent. */
export class BoardError extends Error {
  readonly code: ErrorCode;

  readonly reason: string;

  readonly next: string[];

  readonly retryAt?: number;

  constructor(
    code: ErrorCode,
    reason: string,
    message: string,
    next: string[] = [],
    retryAt?: number,
  ) {
    super(message);
    this.name = "BoardError";
    this.code = code;
    this.reason = reason;
    this.next = next;
    this.retryAt = retryAt;
  }

  toBody(): ErrorBody {
    const body = { code: this.code, reason: this.reason, message: this.message, next: this.next };

    return this.retryAt === undefined ? body : { ...body, retryAt: this.retryAt };
  }
}

export const Envelope = z.union([
  z.object({ ok: z.literal(true), data: z.json() }),
  z.object({ ok: z.literal(false), error: ErrorBody }),
]);

export type Envelope = z.infer<typeof Envelope>;
