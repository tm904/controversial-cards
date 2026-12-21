import "server-only";

import { GameError } from "@/lib/game/engine";
import { getClientIp, rateLimiter } from "./ratelimit";

export const DEFAULT_JSON_MAX_BYTES = 16_384;
/** Imported card lists can be large, but not unbounded. */
export const IMPORT_JSON_MAX_BYTES = 1_500_000;

export async function readJson(
  request: Request,
  maxBytes = DEFAULT_JSON_MAX_BYTES,
): Promise<Record<string, unknown>> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) {
    throw new GameError("Content-Type must be application/json.", 415);
  }

  const rawCl = (request.headers.get("content-length") ?? "").trim();
  if (rawCl) {
    const declared = Number(rawCl);
    if (!Number.isFinite(declared) || declared < 0 || !Number.isInteger(declared)) {
      throw new GameError("Invalid Content-Length header.");
    }
    if (declared > maxBytes) throw new GameError("Request is too large.", 413);
  }

  let text = "";
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new GameError("Request is too large.", 413);
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  }

  try {
    const body: unknown = JSON.parse(text || "{}");
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new GameError("Request body must be a JSON object.");
  }
}

export function assertSameOrigin(request: Request): void {
  const secSite = (request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (secSite === "cross-site") {
    throw new GameError("Cross-site requests are not allowed.", 403);
  }
  const rawOrigin = (request.headers.get("origin") ?? "").trim();
  if (!rawOrigin) return;
  if (rawOrigin.toLowerCase() === "null") {
    throw new GameError("Origin validation failed.", 403);
  }
  let originHost: string;
  try {
    originHost = new URL(rawOrigin).host.toLowerCase();
  } catch {
    throw new GameError("Origin validation failed.", 403);
  }
  const allowedHosts = new Set<string>();
  const host = (request.headers.get("host") ?? "").trim().toLowerCase();
  if (host) allowedHosts.add(host);
  if (process.env.TRUST_PROXY !== "0") {
    for (const part of (request.headers.get("x-forwarded-host") ?? "").split(",")) {
      const clean = part.trim().toLowerCase();
      if (clean) allowedHosts.add(clean);
    }
  }
  if (allowedHosts.size > 0 && !allowedHosts.has(originHost)) {
    throw new GameError("Origin validation failed.", 403);
  }
}

export function enforceRateLimit(
  request: Request,
  bucket: string,
  limit: number,
  windowMs: number,
): void {
  const res = rateLimiter.check(bucket, getClientIp(request), limit, windowMs);
  if (!res.allowed) {
    throw new GameError("Too many requests. Try again shortly.", 429, res.retryAfterSeconds);
  }
}

export function enforceNotBlocked(
  request: Request,
  bucket: string,
  limit: number,
  windowMs: number,
): void {
  const res = rateLimiter.isBlocked(bucket, getClientIp(request), limit, windowMs);
  if (res.blocked) {
    throw new GameError("Too many requests. Try again shortly.", 429, res.retryAfterSeconds);
  }
}

export function errorResponse(error: unknown): Response {
  if (error instanceof GameError) {
    const headers: Record<string, string> = { "Cache-Control": "no-store" };
    if (error.retryAfter) headers["Retry-After"] = String(error.retryAfter);
    return Response.json({ error: error.message }, { status: error.status, headers });
  }
  console.error(error);
  return Response.json(
    { error: "Something went wrong." },
    { status: 500, headers: { "Cache-Control": "no-store" } },
  );
}
