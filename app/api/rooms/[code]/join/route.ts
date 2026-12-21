import { GameError } from "@/lib/game/engine";
import { assertSameOrigin, enforceNotBlocked, enforceRateLimit, errorResponse, readJson } from "@/lib/server/http";
import { getClientIp, rateLimiter } from "@/lib/server/ratelimit";
import { store } from "@/lib/server/store";

/** Join a room. Body: { name }. Returns the player's session { code, playerId, token }. */
export async function POST(request: Request, ctx: RouteContext<"/api/rooms/[code]/join">) {
  try {
    const { code } = await ctx.params;
    assertSameOrigin(request);
    enforceNotBlocked(request, "badRoom", 20, 10 * 60_000);
    enforceRateLimit(request, "joinRoom", 30, 5 * 60_000);
    const body = await readJson(request, 4_096);
    return Response.json(store.join(code, body.name), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof GameError && error.status === 404) {
      rateLimiter.record("badRoom", getClientIp(request), 10 * 60_000);
    }
    return errorResponse(error);
  }
}
