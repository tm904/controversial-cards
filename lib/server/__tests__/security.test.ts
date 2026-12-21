import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/packs", () => ({ BUILT_IN_PACKS: [] }));

import { parseCardList } from "@/lib/game/cards";
import { cleanName, createRoom, findPlayerByToken, GameError } from "@/lib/game/engine";
import { assertSameOrigin, readJson } from "@/lib/server/http";
import { getClientIp, SlidingWindowLimiter } from "@/lib/server/ratelimit";
import { RoomStore } from "@/lib/server/store";

type StreamRequestInit = RequestInit & { duplex: "half" };

async function expectAsyncGameError(promise: Promise<unknown>, status: number): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(GameError);
    expect((err as GameError).status).toBe(status);
    return;
  }
  throw new Error(`Expected GameError(${status}), but promise resolved.`);
}

describe("SlidingWindowLimiter", () => {
  it("enforces per-key limits with retryAfterSeconds and isolates buckets/IPs", () => {
    const limiter = new SlidingWindowLimiter();
    const t0 = 1_000_000;

    expect(limiter.check("join", "1.2.3.4", 2, 10_000, true, t0)).toEqual({
      allowed: true,
      remaining: 1,
      retryAfterSeconds: 0,
    });
    expect(limiter.check("join", "1.2.3.4", 2, 10_000, true, t0 + 100)).toEqual({
      allowed: true,
      remaining: 0,
      retryAfterSeconds: 0,
    });
    const blocked = limiter.check("join", "1.2.3.4", 2, 10_000, true, t0 + 500);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    // Separate IP and separate bucket remain allowed
    expect(limiter.check("join", "5.6.7.8", 2, 10_000, true, t0 + 500).allowed).toBe(true);
    expect(limiter.check("create", "1.2.3.4", 2, 10_000, true, t0 + 500).allowed).toBe(true);

    // Expires once window has elapsed
    expect(limiter.check("join", "1.2.3.4", 2, 10_000, true, t0 + 10_001).allowed).toBe(true);
  });

  it("tracks failure lockouts via record and isBlocked without double-counting", () => {
    const limiter = new SlidingWindowLimiter();
    const t0 = 2_000_000;
    limiter.record("badAuth", "9.9.9.9", 60_000, t0);
    limiter.record("badAuth", "9.9.9.9", 60_000, t0 + 10);
    expect(limiter.isBlocked("badAuth", "9.9.9.9", 2, 60_000, t0 + 20).blocked).toBe(true);
    limiter.reset();
    expect(limiter.isBlocked("badAuth", "9.9.9.9", 2, 60_000, t0 + 20).blocked).toBe(false);
  });

  it("extracts valid forwarded IPs only when trusted", () => {
    const req = new Request("http://localhost/api/rooms", {
      headers: { "cf-connecting-ip": "not-an-ip", "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
    });
    expect(getClientIp(req)).toBe("203.0.113.9");
  });
});

describe("readJson & assertSameOrigin", () => {
  it("rejects non-JSON content types and malformed content lengths", async () => {
    const badType = new Request("http://localhost/api/rooms", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: '{"name":"Alice"}',
    });
    await expectAsyncGameError(readJson(badType), 415);

    const negLen = new Request("http://localhost/api/rooms", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "-5" },
      body: '{"name":"Alice"}',
    });
    await expectAsyncGameError(readJson(negLen), 400);

    const bigLen = new Request("http://localhost/api/rooms", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "99999" },
      body: '{"name":"Alice"}',
    });
    await expectAsyncGameError(readJson(bigLen, 1024), 413);
  });

  it("aborts oversized streamed chunked bodies before buffering past maxBytes", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(4096));
      },
    });
    const init: StreamRequestInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    };
    const req = new Request("http://localhost/api/rooms", init);
    await expectAsyncGameError(readJson(req, 8192), 413);
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("enforces same-origin on browser state-changing requests", () => {
    const crossSite = new Request("https://cards.example/api/rooms", {
      method: "POST",
      headers: { host: "cards.example", "sec-fetch-site": "cross-site" },
    });
    expect(() => assertSameOrigin(crossSite)).toThrow(GameError);

    const nullOrigin = new Request("https://cards.example/api/rooms", {
      method: "POST",
      headers: { host: "cards.example", origin: "null" },
    });
    expect(() => assertSameOrigin(nullOrigin)).toThrow(GameError);

    const evilOrigin = new Request("https://cards.example/api/rooms", {
      method: "POST",
      headers: { host: "cards.example", origin: "https://evil.example" },
    });
    expect(() => assertSameOrigin(evilOrigin)).toThrow(GameError);

    const validSame = new Request("https://cards.example/api/rooms", {
      method: "POST",
      headers: { host: "cards.example", origin: "https://cards.example", "sec-fetch-site": "same-origin" },
    });
    expect(() => assertSameOrigin(validSame)).not.toThrow();

    const noOrigin = new Request("https://cards.example/api/rooms", {
      method: "POST",
      headers: { host: "cards.example" },
    });
    expect(() => assertSameOrigin(noOrigin)).not.toThrow();
  });
});

describe("RoomStore & engine hardening", () => {
  it("caps per-player SSE connections at 4 and sweeps old empty ghost lobbies", () => {
    const s = new RoomStore();
    const baseNow = 10_000_000;
    const sess = s.create("Host", baseNow);
    const closedIds: number[] = [];

    const unsubs = Array.from({ length: 5 }, (_, idx) =>
      s.connect(sess.code, sess.token, {
        send: () => undefined,
        close: () => closedIds.push(idx),
      }),
    );

    expect(closedIds).toEqual([0]);
    for (const u of unsubs) u();

    // After 6 minutes with 0 connections, single-player lobby is evicted
    s.sweep(baseNow + 6 * 60_000);
    expect(() => s.join(sess.code, "Latecomer")).toThrow(GameError);
  });

  it("rejects malformed room codes with 404 before lookup", () => {
    const s = new RoomStore();
    try {
      s.join("TOO-LONG-CODE", "Alice");
      throw new Error("Expected 404");
    } catch (err) {
      expect(err).toBeInstanceOf(GameError);
      expect((err as GameError).status).toBe(404);
    }
  });

  it("enforces global custom pack cap across rooms", () => {
    const s = new RoomStore();
    const prompts = ["Question _."];
    const answers = ["Answer 1."];
    for (let r = 0; r < 20; r++) {
      const host = s.create(`Host${r}`);
      for (let p = 0; p < 10; p++) {
        s.act(host.code, host.token, { type: "importPack", name: `Pack-${r}-${p}`, prompts, answers });
      }
    }
    const extra = s.create("ExtraHost");
    try {
      s.act(extra.code, extra.token, { type: "importPack", name: "OverLimit", prompts, answers });
      throw new Error("Expected 503");
    } catch (err) {
      expect(err).toBeInstanceOf(GameError);
      expect((err as GameError).status).toBe(503);
    } finally {
      s.sweep(Date.now() + 2 * 60 * 60_000);
    }
  });

  it("strips control/BiDi chars from names and cards and validates tokens", () => {
    expect(cleanName("  Al\u0000i\u202ece  ")).toBe("Alice");
    expect(parseCardList(["Bad\u202ecard\u0007!", "Line\nbreak"], "answers")).toEqual({
      cards: ["Badcard!", "Line break"],
      errors: [],
    });

    const { room, player } = createRoom("ABCD", "Host");
    expect(findPlayerByToken(room, player.token)).toBe(player);
    expect(findPlayerByToken(room, "")).toBeUndefined();
    expect(findPlayerByToken(room, player.token.slice(0, -1) + "X")).toBeUndefined();
  });
});
