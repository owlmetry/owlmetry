import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { apiKeys } from "@owlmetry/db";
import type { ApiKeyType, AppPlatform } from "@owlmetry/shared";
import { inArray } from "drizzle-orm";
import {
  buildApp,
  truncateAll,
  seedTestData,
  TEST_CLIENT_KEY,
  TEST_WEB_CLIENT_KEY,
  TEST_ANDROID_CLIENT_KEY,
  TEST_BACKEND_CLIENT_KEY,
  TEST_AGENT_KEY,
  TEST_IMPORT_KEY,
  TEST_BUNDLE_ID,
  TEST_WEB_BUNDLE_ID,
  TEST_SESSION_ID,
} from "./setup.js";
import {
  MAX_RATE_LIMIT_BUCKETS,
  configureRateLimit,
  planRateLimit,
  rateLimit,
  resetRateLimitBuckets,
} from "../middleware/rate-limit.js";
import type { RateLimitScope } from "../middleware/rate-limit.js";
import { loadClientIpConfig } from "../utils/client-ip.js";

const SCOPES: RateLimitScope[] = ["default", "ingest", "identity", "feedback", "attachment"];
const NO_CLIENT_IP = loadClientIpConfig({});
const CF_CLIENT_IP = loadClientIpConfig({ CLIENT_IP_HEADER: "cf-connecting-ip" });
const IP_A = "203.0.113.1";
const IP_B = "203.0.113.2";
const spreadIp = (i: number) => `198.51.${i >> 8}.${i & 0xff}`;
const event = { level: "info", message: "hello", session_id: TEST_SESSION_ID };

interface Caller {
  key?: string;
  /** Value of the CF-Connecting-IP header. */
  ip?: string;
  /** Address of the direct peer. */
  peer?: string;
}

const configure = (clientIp = NO_CLIENT_IP, rateLimitWebKeyMultiplier = 10) =>
  configureRateLimit({ clientIp, rateLimitWebKeyMultiplier });

beforeEach(() => {
  resetRateLimitBuckets();
  configure();
});

describe("planRateLimit", () => {
  const standard = { capacity: 100, refill_tokens: 10, refill_interval_ms: 1000 };

  /** A full batch behind a trusted proxy: every rule for web client keys would show in the plan. */
  function plan(scope: RateLimitScope, key_type: ApiKeyType, app_platform: AppPlatform | null) {
    return planRateLimit(
      {
        auth: { type: "api_key", key_id: "k1", key_type, app_platform },
        body: { events: new Array(100).fill(event) },
        headers: { "cf-connecting-ip": IP_A },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as FastifyRequest,
      scope,
    );
  }

  it.each<[ApiKeyType, AppPlatform | null]>([
    ["client", "apple"],
    ["client", "android"],
    ["client", "backend"],
    ["agent", null],
    ["import", "apple"],
    ["import", "web"],
  ])("a non-web key (%s, %s) keeps the bucket key:<id>, 100 / 10 per second, at cost 1, and no identity limit", (keyType, platform) => {
    configure(CF_CLIENT_IP);
    for (const scope of SCOPES) {
      expect(plan(scope, keyType, platform)).toEqual({
        per_ip: false,
        charges: scope === "identity" ? [] : [{ bucket: "key:k1", limit: standard, cost: 1 }],
      });
    }
  });

  it("a user keeps the bucket user:<id>, and has no identity limit", () => {
    for (const scope of SCOPES) {
      expect(planRateLimit({ auth: { type: "user", user_id: "u1" } } as unknown as FastifyRequest, scope)).toEqual({
        per_ip: false,
        charges: scope === "identity" ? [] : [{ bucket: "user:u1", limit: standard, cost: 1 }],
      });
    }
  });

  it("a web client key gets the per-IP, scoped and general buckets", () => {
    configure(CF_CLIENT_IP);
    const ceiling = { capacity: 1000, refill_tokens: 100, refill_interval_ms: 1000 };
    const buckets = (scope: RateLimitScope) =>
      plan(scope, "client", "web").charges.map(({ bucket, limit, cost }) => [
        bucket,
        limit.capacity,
        limit.refill_tokens,
        limit.refill_interval_ms,
        cost,
      ]);
    const general = (cost: number) => ["webkey:k1", ceiling.capacity, ceiling.refill_tokens, ceiling.refill_interval_ms, cost];
    const ip = `webip:k1:${IP_A}`;

    expect(buckets("default")).toEqual([[ip, 100, 10, 1000, 1], general(1)]);
    expect(buckets("ingest")).toEqual([[ip, 100, 10, 1000, 5], general(5)]);
    expect(buckets("identity")).toEqual([
      [`${ip}:identity`, 30, 1, 1000, 1],
      ["webkey:k1:identity", 200, 20, 1000, 1],
      general(1),
    ]);
    expect(buckets("feedback")).toEqual([
      [`${ip}:feedback`, 5, 1, 60_000, 1],
      ["webkey:k1:feedback", 30, 1, 5000, 1],
      general(1),
    ]);
    expect(buckets("attachment")).toEqual([
      [`${ip}:attachment`, 20, 1, 10_000, 1],
      ["webkey:k1:attachment", 60, 1, 1000, 1],
      general(1),
    ]);
  });

  it.each([
    [undefined, 1],
    [null, 1],
    [{}, 1],
    [{ events: "x" }, 1],
    [{ events: [] }, 1],
    [{ events: new Array(20) }, 1],
    [{ events: new Array(21) }, 2],
    [{ events: new Array(100) }, 5],
    // The route rejects it with 400, so it must not cost more than a bucket can hold.
    [{ events: new Array(50_000) }, 5],
  ])("web ingest costs one token per 20 events (case %#)", (body, cost) => {
    const auth = { type: "api_key", key_id: "k1", key_type: "client", app_platform: "web" };
    const request = { auth, body, headers: {}, socket: {} } as unknown as FastifyRequest;
    expect(planRateLimit(request, "ingest").charges).toMatchObject([{ bucket: "webkey:k1", cost }]);
  });
});

describe("rate-limited routes", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await truncateAll();
    await seedTestData();
  });

  beforeEach(() => {
    // Frozen clock: a bucket refills only when a test moves the time.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await app.close();
  });

  function post(url: string, payload: object, { key = TEST_WEB_CLIENT_KEY, ip, peer }: Caller = {}) {
    return app.inject({
      method: "POST",
      url,
      remoteAddress: peer,
      headers: { authorization: `Bearer ${key}`, ...(ip ? { "cf-connecting-ip": ip } : {}) },
      payload,
    });
  }

  const ingest = (caller?: Caller, eventCount = 1) =>
    post(
      "/v1/ingest",
      {
        bundle_id: caller?.key === TEST_CLIENT_KEY ? TEST_BUNDLE_ID : TEST_WEB_BUNDLE_ID,
        events: new Array(eventCount).fill(event),
      },
      caller,
    );
  /** Costs the same tokens as `ingest`, but the route stops at the bundle check and stores nothing. */
  const cheapIngest = (caller?: Caller, eventCount = 1) =>
    post("/v1/ingest", { bundle_id: "wrong", events: new Array(eventCount).fill(event) }, caller);
  const feedback = (caller?: Caller) =>
    post(
      "/v1/feedback",
      { bundle_id: caller?.key === TEST_CLIENT_KEY ? TEST_BUNDLE_ID : TEST_WEB_BUNDLE_ID, message: "hi", is_dev: true },
      caller,
    );
  // The empty bodies get 400 from the route, after the limiter.
  const claim = (caller?: Caller) => post("/v1/identity/claim", {}, caller);
  const setProperties = (caller?: Caller) => post("/v1/identity/properties", {}, caller);
  const reserve = (caller?: Caller) => post("/v1/ingest/attachment", {}, caller);

  /** Sends `count` requests and expects that the limiter lets all of them pass. */
  async function expectPass(count: number, send: (i: number) => ReturnType<typeof post>) {
    for (let start = 0; start < count; start += 50) {
      const size = Math.min(50, count - start);
      const batch = await Promise.all(Array.from({ length: size }, (_, i) => send(start + i)));
      expect(batch.filter((res) => res.statusCode === 429)).toHaveLength(0);
    }
  }

  function expectLimited(res: Awaited<ReturnType<typeof post>>, scope: "key" | "key+ip", retryAfter?: number) {
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: "Rate limit exceeded" });
    expect(res.headers["x-ratelimit-scope"]).toBe(scope);
    if (retryAfter !== undefined) expect(res.headers["retry-after"]).toBe(String(retryAfter));
  }

  describe("non-web keys", () => {
    const apple = { key: TEST_CLIENT_KEY, ip: IP_A };

    it("an apple client key keeps one per-key bucket, and a 100-event batch costs 1", async () => {
      configure(CF_CLIENT_IP);
      const first = await ingest(apple, 100);
      expect(first.statusCode).toBe(200);
      expect(first.headers["x-ratelimit-scope"]).toBe("key");
      await expectPass(99, (i) => cheapIngest({ ...apple, ip: spreadIp(i) }, 100));
      expectLimited(await ingest({ ...apple, ip: IP_B }), "key", 1);

      vi.advanceTimersByTime(1000);
      await expectPass(10, () => cheapIngest(apple));
      expectLimited(await ingest(apple), "key", 1);
    });

    it("ingest, feedback, attachment and default routes share that bucket", async () => {
      await expectPass(97, () => cheapIngest(apple));
      await expectPass(1, () => feedback(apple));
      await expectPass(1, () => reserve(apple));
      await expectPass(1, () => post("/v1/questionnaires/dismiss", {}, apple));
      expectLimited(await cheapIngest(apple), "key");
      expectLimited(await feedback(apple), "key");
      expectLimited(await reserve(apple), "key");
      expectLimited(await post("/v1/questionnaires/dismiss", {}, apple), "key");
    });

    it("identity calls take no ingest tokens, and pass when the ingest bucket is empty", async () => {
      await expectPass(101, () => claim(apple));
      await expectPass(101, () => setProperties(apple));
      await expectPass(100, () => cheapIngest(apple));
      expectLimited(await cheapIngest(apple), "key", 1);
      await expectPass(1, () => claim(apple));
      await expectPass(1, () => setProperties(apple));
      await expectPass(1, () => post("/v1/identity/attribution/apple-search-ads", {}, apple));
    });

    it("an agent key keeps its limit on read routes", async () => {
      const read = () =>
        app.inject({ method: "GET", url: "/v1/events?limit=1", headers: { authorization: `Bearer ${TEST_AGENT_KEY}` } });
      expect((await read()).headers["x-ratelimit-scope"]).toBe("key");
      await expectPass(99, read);
      expectLimited(await read(), "key", 1);
    });
  });

  describe("identity routes never limit a key that is not a web client key", () => {
    beforeAll(async () => {
      // The seeded keys lack permissions that would stop the request before the limiter.
      await app.db
        .update(apiKeys)
        .set({ permissions: ["events:read", "events:write", "users:write"] })
        .where(inArray(apiKeys.secret, [TEST_ANDROID_CLIENT_KEY, TEST_BACKEND_CLIENT_KEY, TEST_AGENT_KEY]));
    });

    it.each([
      ["claim", "apple", TEST_CLIENT_KEY],
      ["claim", "android", TEST_ANDROID_CLIENT_KEY],
      ["claim", "backend", TEST_BACKEND_CLIENT_KEY],
      ["claim", "agent", TEST_AGENT_KEY],
      ["claim", "import", TEST_IMPORT_KEY],
      ["properties", "apple", TEST_CLIENT_KEY],
      ["properties", "android", TEST_ANDROID_CLIENT_KEY],
      ["properties", "backend", TEST_BACKEND_CLIENT_KEY],
      ["properties", "agent", TEST_AGENT_KEY],
      ["properties", "import", TEST_IMPORT_KEY],
      ["attribution/apple-search-ads", "apple", TEST_CLIENT_KEY],
    ])("POST /v1/identity/%s with the %s key", async (path, _name, key) => {
      configure(CF_CLIENT_IP);
      const statuses = new Set<number>();
      await expectPass(150, async () => {
        const res = await post(`/v1/identity/${path}`, {}, { key, ip: IP_A });
        statuses.add(res.statusCode);
        expect(res.headers).not.toHaveProperty("x-ratelimit-scope");
        return res;
      });
      // 400 comes from the route: no request stopped at the permission check.
      expect([...statuses]).toEqual([400]);
    });
  });

  describe("web client key without a client IP", () => {
    it("gets the general ceiling", { timeout: 60_000 }, async () => {
      const first = await ingest();
      expect(first.statusCode).toBe(200);
      expect(first.headers["x-ratelimit-scope"]).toBe("key");
      await expectPass(999, () => cheapIngest());
      expectLimited(await ingest(), "key", 1);
    });

    it("a 100-event batch from a web key costs 5 tokens", { timeout: 60_000 }, async () => {
      expect((await ingest({}, 100)).statusCode).toBe(200);
      await expectPass(199, () => cheapIngest({}, 100));
      expectLimited(await ingest({}, 100), "key", 1);
    });

    it("multiplier 1 restores today's limit", async () => {
      configure(NO_CLIENT_IP, 1);
      await expectPass(100, () => cheapIngest());
      expectLimited(await cheapIngest(), "key", 1);
      vi.advanceTimersByTime(1000);
      await expectPass(10, () => cheapIngest());
      expectLimited(await cheapIngest(), "key", 1);
    });

    it("rejects a batch that costs more than the tokens left, without taking them", async () => {
      configure(NO_CLIENT_IP, 1);
      await expectPass(97, () => cheapIngest());
      expectLimited(await cheapIngest({}, 100), "key", 1);
      await expectPass(3, () => cheapIngest());
      expectLimited(await cheapIngest(), "key", 1);
    });

    it("the feedback, identity and attachment ceilings hold", async () => {
      await expectPass(30, () => feedback());
      expectLimited(await feedback(), "key", 5);
      await expectPass(60, () => reserve());
      expectLimited(await reserve(), "key", 1);
      await expectPass(200, () => claim());
      expectLimited(await claim(), "key", 1);
      expect((await ingest()).statusCode).toBe(200);
    });
  });

  describe("web client key behind a trusted proxy", () => {
    beforeEach(() => configure(CF_CLIENT_IP));

    it("is bucketed per client IP", async () => {
      await expectPass(100, () => cheapIngest({ ip: IP_A }));
      expectLimited(await ingest({ ip: IP_A }), "key+ip", 1);

      const other = await ingest({ ip: IP_B });
      expect(other.statusCode).toBe(200);
      expect(other.headers["x-ratelimit-scope"]).toBe("key+ip");
    });

    it("ignores a forged header from an untrusted peer", async () => {
      configure(CF_CLIENT_IP, 1);
      const forged = (i: number) => cheapIngest({ ip: spreadIp(i), peer: "192.0.2.50" });
      expect((await forged(0)).headers["x-ratelimit-scope"]).toBe("key");
      await expectPass(99, forged);
      expectLimited(await forged(100), "key", 1);
    });

    it("the ceiling stops a spread over many IPs", async () => {
      configure(CF_CLIENT_IP, 1);
      await expectPass(100, (i) => cheapIngest({ ip: spreadIp(i) }));
      expectLimited(await cheapIngest({ ip: IP_A }), "key+ip", 1);
    });

    it("a throttled IP does not drain the ceiling", async () => {
      configure(CF_CLIENT_IP, 2);
      await expectPass(100, () => cheapIngest({ ip: IP_A }));
      for (let i = 0; i < 20; i++) expectLimited(await cheapIngest({ ip: IP_A }), "key+ip");
      await expectPass(100, () => cheapIngest({ ip: IP_B }));
      expectLimited(await cheapIngest({ ip: spreadIp(0) }), "key+ip");
    });

    it("a full ceiling does not drain the IP bucket", async () => {
      configure(CF_CLIENT_IP, 1);
      await expectPass(1, () => cheapIngest({ ip: IP_A }));
      await expectPass(99, (i) => cheapIngest({ ip: spreadIp(i) }));
      for (let i = 0; i < 20; i++) expectLimited(await cheapIngest({ ip: IP_A }), "key+ip");

      // A higher ceiling leaves the visitor's own bucket as the only bound. It still had 99 tokens, so one
      // second fills it; the 20 rejected requests would have left it short.
      configure(CF_CLIENT_IP, 100);
      vi.advanceTimersByTime(1000);
      await expectPass(100, () => cheapIngest({ ip: IP_A }));
      expectLimited(await cheapIngest({ ip: IP_A }), "key+ip");
    });

    it("feedback is limited to 5 per IP, and Retry-After reflects the refill interval", async () => {
      await expectPass(5, () => feedback({ ip: IP_A }));
      expectLimited(await feedback({ ip: IP_A }), "key+ip", 60);
      expect((await feedback({ ip: IP_B })).statusCode).toBe(201);

      vi.advanceTimersByTime(45_500);
      expectLimited(await feedback({ ip: IP_A }), "key+ip", 15);
      vi.advanceTimersByTime(14_500);
      expect((await feedback({ ip: IP_A })).statusCode).toBe(201);
      expectLimited(await feedback({ ip: IP_A }), "key+ip", 60);
    });

    it("feedback per-key ceiling holds across many IPs", async () => {
      await expectPass(30, (i) => feedback({ ip: spreadIp(i) }));
      expectLimited(await feedback({ ip: spreadIp(30) }), "key+ip", 5);
    });

    it.each([
      ["claim", claim],
      ["properties", setProperties],
    ])("identity/%s: the per-IP limit and the per-key ceiling hold, apart from ingest", async (_path, send) => {
      await expectPass(30, () => send({ ip: IP_A }));
      expectLimited(await send({ ip: IP_A }), "key+ip", 1);
      await expectPass(170, (i) => send({ ip: spreadIp(i) }));
      expectLimited(await send({ ip: IP_B }), "key+ip", 1);
      expect((await ingest({ ip: IP_A })).statusCode).toBe(200);
    });

    it("claim and properties share the identity buckets", async () => {
      await expectPass(15, () => claim({ ip: IP_A }));
      await expectPass(15, () => setProperties({ ip: IP_A }));
      expectLimited(await claim({ ip: IP_A }), "key+ip", 1);
      expectLimited(await setProperties({ ip: IP_A }), "key+ip", 1);
    });

    it("the bucket cap falls back to the per-key buckets", { timeout: 60_000 }, async () => {
      expect((await cheapIngest({ ip: IP_A })).headers["x-ratelimit-scope"]).toBe("key+ip");

      const reply = { header: () => reply, code: () => reply, send: () => reply } as unknown as FastifyReply;
      for (let i = 0; i < MAX_RATE_LIMIT_BUCKETS; i++) {
        await rateLimit({ auth: { type: "user", user_id: `u${i}` } } as unknown as FastifyRequest, reply);
      }

      await expectPass(30, async (i) => {
        const res = await feedback({ ip: spreadIp(i) });
        expect(res.headers["x-ratelimit-scope"]).toBe("key");
        return res;
      });
      expectLimited(await feedback({ ip: spreadIp(30) }), "key", 5);
      // A visitor who already has a bucket keeps it.
      expect((await cheapIngest({ ip: IP_A })).headers["x-ratelimit-scope"]).toBe("key+ip");
    });
  });
});

describe("rate-limit settings from the environment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    ["", 10],
    ["25", 25],
    ["0", 1],
    ["-3", 1],
    ["5000", 100],
    ["many", 10],
  ])("RATE_LIMIT_WEB_KEY_MULTIPLIER '%s' -> %d", async (value, expected) => {
    vi.stubEnv("RATE_LIMIT_WEB_KEY_MULTIPLIER", value);
    vi.resetModules();
    const { config } = await import("../config.js");
    expect(config.rateLimitWebKeyMultiplier).toBe(expected);
  });

  it("the client IP header, the trusted peers and the multiplier reach the limiter", async () => {
    vi.stubEnv("CLIENT_IP_HEADER", "X-Real-IP");
    vi.stubEnv("TRUSTED_PROXY_PEERS", "192.0.2.10");
    vi.stubEnv("RATE_LIMIT_WEB_KEY_MULTIPLIER", "25");
    vi.resetModules();
    const { config } = await import("../config.js");
    // The same call as in index.ts.
    configureRateLimit(config);

    const plan = (remoteAddress: string) =>
      planRateLimit(
        {
          auth: { type: "api_key", key_id: "k1", key_type: "client", app_platform: "web" },
          headers: { "x-real-ip": IP_A },
          socket: { remoteAddress },
        } as unknown as FastifyRequest,
        "default",
      );
    const general = { bucket: "webkey:k1", limit: { capacity: 2500, refill_tokens: 250 } };
    expect(plan("192.0.2.10")).toMatchObject({ per_ip: true, charges: [{ bucket: `webip:k1:${IP_A}` }, general] });
    expect(plan("127.0.0.1")).toMatchObject({ per_ip: false, charges: [general] });
  });
});
