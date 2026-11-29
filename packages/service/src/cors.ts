import { BoardError, IDEMPOTENCY_HEADER, SUB_HEADER } from "@beachside-internal/beachbar-protocol";

const METHODS = ["GET", "POST", "PATCH", "DELETE"];

const REQUEST_HEADERS = ["Authorization", "Content-Type", IDEMPOTENCY_HEADER, SUB_HEADER];

const LOWER_REQUEST_HEADERS = REQUEST_HEADERS.map((header) => header.toLowerCase());

export function boardOrigin(request: Request, configured: string | undefined): string | null {
  const origin = request.headers.get("Origin");

  if (origin === null) return null;

  const allowed = (configured ?? "").split(",").map((value) => value.trim());

  if (
    !/^https?:\/\/[^/\s?#]+$/.test(origin) ||
    (origin !== new URL(request.url).origin && !allowed.includes(origin))
  ) {
    throw new BoardError("FORBIDDEN", "origin_not_allowed", "This request origin is not allowed.");
  }

  return origin;
}

export function boardPreflight(request: Request, origin: string | null): Response | null {
  if (origin === null || request.method !== "OPTIONS") return null;

  const method = request.headers.get("Access-Control-Request-Method");

  const headers = (request.headers.get("Access-Control-Request-Headers") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

  if (
    method === null ||
    !METHODS.includes(method) ||
    !headers.every((name) => LOWER_REQUEST_HEADERS.includes(name))
  ) {
    throw new BoardError(
      "FORBIDDEN",
      "preflight_not_allowed",
      "This browser request is not allowed.",
    );
  }

  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": METHODS.join(", "),
      "Access-Control-Allow-Headers": REQUEST_HEADERS.join(", "),
      Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      "Cache-Control": "no-store",
    },
  });
}

export function withBoardCors(response: Response, origin: string | null): Response {
  if (origin === null) return response;

  const headers = new Headers(response.headers);

  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Expose-Headers", "Retry-After");
  headers.append("Vary", "Origin");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    webSocket: response.webSocket ?? undefined,
  });
}
