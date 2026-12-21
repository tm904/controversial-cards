import { GameError } from "@/lib/game/engine";
import type { Action } from "@/lib/game/types";
import {
  assertSameOrigin,
  enforceNotBlocked,
  enforceRateLimit,
  errorResponse,
  IMPORT_JSON_MAX_BYTES,
  readJson,
} from "@/lib/server/http";
import { getClientIp, rateLimiter } from "@/lib/server/ratelimit";
import { store } from "@/lib/server/store";

/**
 * Perform a game action. Header `x-player-token`, body: an Action ({ type, ...fields }).
 * The new state is pushed to everyone over the events stream; this only returns { ok }.
 */
export async function POST(request: Request, ctx: RouteContext<"/api/rooms/[code]/action">) {
  try {
    const { code } = await ctx.params;
    assertSameOrigin(request);
    enforceNotBlocked(request, "badAuth", 25, 10 * 60_000);
    enforceRateLimit(request, "action", 120, 60_000);
    const token = request.headers.get("x-player-token") ?? "";
    const action = (await readJson(request, IMPORT_JSON_MAX_BYTES)) as unknown as Action;
    if (action?.type === "importPack") {
      enforceRateLimit(request, "importPack", 10, 10 * 60_000);
    }
    const result = store.act(code, token, action);
    return Response.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof GameError && (error.status === 401 || error.status === 404)) {
      rateLimiter.record("badAuth", getClientIp(request), 10 * 60_000);
    }
    return errorResponse(error);
  }
}
