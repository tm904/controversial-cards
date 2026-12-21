import { GameError } from "@/lib/game/engine";
import { assertSameOrigin, enforceRateLimit, errorResponse, readJson } from "@/lib/server/http";
import { rateLimiter } from "@/lib/server/ratelimit";
import { store } from "@/lib/server/store";

/** Create a room. Body: { name }. Returns the host's session { code, playerId, token }. */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    enforceRateLimit(request, "createRoom", 10, 10 * 60_000);
    const globalBurst = rateLimiter.check("createRoomGlobal", "*", 60, 60_000);
    if (!globalBurst.allowed) {
      throw new GameError("Too many rooms created recently. Try again shortly.", 429, globalBurst.retryAfterSeconds);
    }
    const body = await readJson(request, 4_096);
    return Response.json(store.create(body.name), {
      status: 201,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
