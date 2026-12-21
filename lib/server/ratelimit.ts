import { isIP } from "node:net";

const DEFAULT_MAX_GC_WINDOW_MS = 15 * 60_000;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();
  private lastGc = Date.now();

  private gc(now: number, maxWindowMs = DEFAULT_MAX_GC_WINDOW_MS): void {
    if (now - this.lastGc < 60_000 && this.hits.size < 5_000) return;
    this.lastGc = now;
    const cutoff = now - maxWindowMs;
    for (const [k, timestamps] of this.hits.entries()) {
      const kept = timestamps.filter((t) => t > cutoff);
      if (kept.length > 0) this.hits.set(k, kept);
      else this.hits.delete(k);
    }
    if (this.hits.size > 10_000) {
      const sorted = Array.from(this.hits.entries()).sort(
        (a, b) => (b[1][b[1].length - 1] ?? 0) - (a[1][a[1].length - 1] ?? 0),
      );
      this.hits = new Map(sorted.slice(0, 5_000));
    }
  }

  check(
    bucket: string,
    key: string,
    limit: number,
    windowMs: number,
    consume = true,
    now = Date.now(),
  ): RateLimitResult {
    this.gc(now, Math.max(windowMs, DEFAULT_MAX_GC_WINDOW_MS));
    const mapKey = `${bucket}:${key}`;
    const cutoff = now - windowMs;
    const recent = (this.hits.get(mapKey) ?? []).filter((t) => t > cutoff);
    if (recent.length >= limit) {
      this.hits.set(mapKey, recent);
      const oldest = recent[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    if (consume) recent.push(now);
    if (recent.length > 0) this.hits.set(mapKey, recent);
    else this.hits.delete(mapKey);
    return { allowed: true, remaining: Math.max(0, limit - recent.length), retryAfterSeconds: 0 };
  }

  isBlocked(
    bucket: string,
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
  ): { blocked: boolean; retryAfterSeconds: number } {
    const res = this.check(bucket, key, limit, windowMs, false, now);
    return { blocked: !res.allowed, retryAfterSeconds: res.retryAfterSeconds };
  }

  record(bucket: string, key: string, windowMs: number, now = Date.now()): void {
    this.gc(now, Math.max(windowMs, DEFAULT_MAX_GC_WINDOW_MS));
    const mapKey = `${bucket}:${key}`;
    const cutoff = now - windowMs;
    const recent = (this.hits.get(mapKey) ?? []).filter((t) => t > cutoff);
    recent.push(now);
    this.hits.set(mapKey, recent);
  }

  reset(): void {
    this.hits.clear();
    this.lastGc = Date.now();
  }
}

export function getClientIp(request: Request): string {
  if (process.env.TRUST_PROXY === "0") return "direct";
  const candidates = [
    request.headers.get("cf-connecting-ip"),
    request.headers.get("x-real-ip"),
    request.headers.get("x-forwarded-for")?.split(",")[0],
  ];
  for (const raw of candidates) {
    const clean = (raw ?? "").trim();
    if (clean && isIP(clean) !== 0) return clean;
  }
  return "unknown";
}

const globalLimiter = globalThis as typeof globalThis & { __ccRateLimiter?: SlidingWindowLimiter };
export const rateLimiter = (globalLimiter.__ccRateLimiter ??= new SlidingWindowLimiter());
