import type { FastifyRequest, FastifyReply } from "fastify";
import { MAX_BATCH_SIZE } from "@owlmetry/shared";
import { DEFAULT_WEB_KEY_MULTIPLIER } from "../config.js";
import { resolveClientIp } from "../utils/client-ip.js";
import type { ClientIpConfig } from "../utils/client-ip.js";
import { isWebClientKey } from "./auth.js";

export type RateLimitScope = "default" | "ingest" | "identity" | "feedback" | "attachment";

interface Limit {
  /** Burst size; a new bucket starts full. */
  capacity: number;
  refill_tokens: number;
  refill_interval_ms: number;
}

interface TokenBucket {
  tokens: number;
  last_refill: number;
}

interface Charge {
  bucket: string;
  limit: Limit;
  cost: number;
}

export interface RateLimitPlan {
  /** Set when a per-IP bucket applies; it comes first in `charges`. */
  per_ip: boolean;
  charges: Charge[];
}

/** Per-IP buckets stop being created at this size, so spoofed or rotating addresses cannot exhaust memory. */
export const MAX_RATE_LIMIT_BUCKETS = 50_000;
export const WEB_INGEST_EVENTS_PER_TOKEN = 20;

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

const tokenLimit = (capacity: number, refill_tokens: number, refill_interval_ms = 1000): Limit => ({
  capacity,
  refill_tokens,
  refill_interval_ms,
});

// Every bucket must refill completely within CLEANUP_INTERVAL_MS. Otherwise
// the cleanup would hand a throttled caller a full bucket.
const STANDARD_LIMIT = tokenLimit(100, 10);

const WEB_IP_LIMITS: Record<RateLimitScope, Limit> = {
  default: STANDARD_LIMIT,
  ingest: STANDARD_LIMIT,
  identity: tokenLimit(30, 1),
  feedback: tokenLimit(5, 1, 60_000),
  attachment: tokenLimit(20, 1, 10_000),
};

const WEB_KEY_LIMITS: Partial<Record<RateLimitScope, Limit>> = {
  identity: tokenLimit(200, 20),
  feedback: tokenLimit(30, 1, 5_000),
  attachment: tokenLimit(60, 1),
};

const buckets = new Map<string, TokenBucket>();

let clientIpConfig: ClientIpConfig = { header: null, trustedPeers: [] };
let webKeyMultiplier = DEFAULT_WEB_KEY_MULTIPLIER;

/** Takes the application config as it is, so that a test can cover the path from the environment to the limiter. */
export function configureRateLimit(config: { clientIp: ClientIpConfig; rateLimitWebKeyMultiplier: number }): void {
  clientIpConfig = config.clientIp;
  webKeyMultiplier = config.rateLimitWebKeyMultiplier;
}

/** Test helper: every caller starts with full buckets again. */
export function resetRateLimitBuckets(): void {
  buckets.clear();
}

function webIngestCost(body: unknown): number {
  const events = (body as { events?: unknown } | null | undefined)?.events;
  if (!Array.isArray(events)) return 1;
  // The route answers 400 to an oversized batch. Without this cap the cost
  // could exceed the burst size, and the caller would get 429 forever.
  const count = Math.min(events.length, MAX_BATCH_SIZE);
  return Math.max(1, Math.ceil(count / WEB_INGEST_EVENTS_PER_TOKEN));
}

/** The buckets that a request is charged to, and how much; no charges means no limit. Exported for tests. */
export function planRateLimit(request: FastifyRequest, scope: RateLimitScope): RateLimitPlan {
  const auth = request.auth;
  // Shipped mobile SDKs do not retry a 4xx: a 429 on an identity route would
  // lose the user properties. So only web client keys are limited there.
  if (scope === "identity" && auth && !isWebClientKey(auth)) return { per_ip: false, charges: [] };

  if (!auth || auth.type === "user") {
    const bucket = auth ? `user:${auth.user_id}` : `ip:${request.ip}`;
    return { per_ip: false, charges: [{ bucket, limit: STANDARD_LIMIT, cost: 1 }] };
  }

  if (!isWebClientKey(auth)) {
    return { per_ip: false, charges: [{ bucket: `key:${auth.key_id}`, limit: STANDARD_LIMIT, cost: 1 }] };
  }

  // A web client key is public and shared by every visitor of the site: bound
  // each visitor where the address is known, and always bound the key.
  const cost = scope === "ingest" ? webIngestCost(request.body) : 1;
  const suffix = scope === "default" || scope === "ingest" ? "" : `:${scope}`;
  const charges: Charge[] = [];

  let per_ip = false;
  const ip = resolveClientIp(request, clientIpConfig);
  if (ip) {
    const bucket = `webip:${auth.key_id}:${ip}${suffix}`;
    per_ip = buckets.has(bucket) || buckets.size < MAX_RATE_LIMIT_BUCKETS;
    if (per_ip) charges.push({ bucket, limit: WEB_IP_LIMITS[scope], cost });
  }

  const keyLimit = WEB_KEY_LIMITS[scope];
  if (keyLimit) charges.push({ bucket: `webkey:${auth.key_id}${suffix}`, limit: keyLimit, cost });

  charges.push({
    bucket: `webkey:${auth.key_id}`,
    limit: tokenLimit(STANDARD_LIMIT.capacity * webKeyMultiplier, STANDARD_LIMIT.refill_tokens * webKeyMultiplier),
    cost,
  });
  return { per_ip, charges };
}

/** The bucket with its refill applied. A new bucket is not stored until it is charged. */
function refilledBucket({ bucket: key, limit }: Charge, now: number): TokenBucket {
  const bucket = buckets.get(key);
  if (!bucket) return { tokens: limit.capacity, last_refill: now };

  const intervals = Math.floor((now - bucket.last_refill) / limit.refill_interval_ms);
  if (intervals > 0) {
    bucket.tokens = Math.min(limit.capacity, bucket.tokens + intervals * limit.refill_tokens);
    // Keep the started interval, so that Retry-After stays exact.
    bucket.last_refill += intervals * limit.refill_interval_ms;
  }
  return bucket;
}

/** Milliseconds until the bucket holds the tokens of the charge; 0 when it holds them now. */
function waitMs({ limit, cost }: Charge, bucket: TokenBucket, now: number): number {
  if (bucket.tokens >= cost) return 0;
  const intervals = Math.ceil((cost - bucket.tokens) / limit.refill_tokens);
  return bucket.last_refill + intervals * limit.refill_interval_ms - now;
}

export function createRateLimit(scope: RateLimitScope) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const now = Date.now();
    const plan = planRateLimit(request, scope);
    if (plan.charges.length === 0) return;
    reply.header("X-RateLimit-Scope", plan.per_ip ? "key+ip" : "key");

    // Check every bucket before a token is taken: a throttled visitor must not
    // drain the ceiling of the site, nor a full ceiling the visitor's bucket.
    const checked = plan.charges.map((charge) => ({ charge, bucket: refilledBucket(charge, now) }));
    const wait = Math.max(...checked.map(({ charge, bucket }) => waitMs(charge, bucket, now)));
    if (wait > 0) {
      reply.header("Retry-After", String(Math.ceil(wait / 1000)));
      return reply.code(429).send({ error: "Rate limit exceeded" });
    }

    for (const { charge, bucket } of checked) {
      bucket.tokens -= charge.cost;
      buckets.set(charge.bucket, bucket);
    }
  };
}

export const rateLimit = createRateLimit("default");

// Cleanup old buckets every 5 minutes
setInterval(() => {
  const cutoff = Date.now() - CLEANUP_INTERVAL_MS;
  for (const [key, bucket] of buckets) {
    if (bucket.last_refill < cutoff) {
      buckets.delete(key);
    }
  }
}, CLEANUP_INTERVAL_MS).unref();
