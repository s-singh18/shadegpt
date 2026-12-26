import { unstable_rethrow } from "next/navigation";
import type { z } from "zod";

export const NO_STORE = { "Cache-Control": "no-store" } as const;

export type ErrorCode = "bad_request" | "unauthorized" | "forbidden" | "not_found" | "conflict" | "too_large" | "rate_limited" | "unavailable" | "internal";

export function jsonError(status: number, code: ErrorCode, message: string): Response {
  return Response.json({ error: { code, message } }, { status, headers: NO_STORE });
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Parse a JSON body against a schema, with a size cap. Throws HttpError. */
export async function readBody<T>(req: Request, schema: z.ZodType<T>, maxBytes = 256_000): Promise<T> {
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "too_large", "Request body too large.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad_request", "Body must be JSON.");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, "bad_request", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** Wrap a handler so HttpErrors become JSON errors and anything else a generic 500. */
export function handle<A extends unknown[]>(fn: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (e) {
      unstable_rethrow(e); // Next's own control-flow errors (e.g. prerender bail-out) must pass through
      if (e instanceof HttpError) return jsonError(e.status, e.code, e.message);
      console.error(`[api] ${(e as Error).name}: ${(e as Error).message}`);
      return jsonError(500, "internal", "Something went wrong.");
    }
  };
}
