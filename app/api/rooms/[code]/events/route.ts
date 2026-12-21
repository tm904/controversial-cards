import type { NextRequest } from "next/server";
import { GameError, PING_INTERVAL_MS } from "@/lib/game/engine";
import type { ServerEvent } from "@/lib/game/types";
import { getClientIp, rateLimiter } from "@/lib/server/ratelimit";
import { store } from "@/lib/server/store";

/**
 * Server-Sent Events stream of the room, personalised for the player: GET ?token=...
 * Sends a `state` event on every change. Errors are sent as an `error` event (with a
 * 200 status) so the client can tell "room gone" apart from a network blip.
 */
export async function GET(request: NextRequest, ctx: RouteContext<"/api/rooms/[code]/events">) {
  if ((request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase() === "cross-site") {
    return Response.json(
      { error: "Cross-site requests are not allowed." },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const clientIp = getClientIp(request);
  const badAuth = rateLimiter.isBlocked("badAuth", clientIp, 25, 10 * 60_000);
  if (badAuth.blocked) {
    return Response.json(
      { error: "Too many requests. Try again shortly." },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(badAuth.retryAfterSeconds) } },
    );
  }
  const rl = rateLimiter.check("events", clientIp, 60, 60_000);
  if (!rl.allowed) {
    return Response.json(
      { error: "Too many requests. Try again shortly." },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(rl.retryAfterSeconds) } },
    );
  }

  const { code } = await ctx.params;
  const token = request.nextUrl.searchParams.get("token") ?? "";
  const encoder = new TextEncoder();

  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const write = (chunk: string) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          close();
        }
      };
      const send = (event: ServerEvent) => write(`data: ${JSON.stringify(event)}\n\n`);
      // Keeps proxies from closing an idle stream, and lets the client spot a dead one.
      const keepAlive = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS);

      let disconnect = () => {};
      function close() {
        if (!open) return;
        open = false;
        clearInterval(keepAlive);
        disconnect();
        try {
          controller.close();
        } catch {
          // already closed by the client
        }
      }
      cleanup = close;
      request.signal.addEventListener("abort", close);

      try {
        disconnect = store.connect(code, token, { send, close: () => close() });
      } catch (error) {
        const known = error instanceof GameError;
        if (known && (error.status === 401 || error.status === 404)) {
          rateLimiter.record("badAuth", clientIp, 10 * 60_000);
        }
        send({
          type: "error",
          code: known && error.status === 404 ? "ROOM_NOT_FOUND" : "INVALID_TOKEN",
          message: known ? error.message : "Couldn't connect to the room.",
        });
        close();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform keeps compression from buffering the stream
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}
