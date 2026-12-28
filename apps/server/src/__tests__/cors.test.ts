import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import Fastify from "fastify";
import type { FastifyInstance, HTTPMethods } from "fastify";
import {
  buildApp,
  truncateAll,
  seedTestData,
  TEST_BUNDLE_ID,
  TEST_CLIENT_KEY,
  TEST_DASHBOARD_ORIGIN,
  TEST_SESSION_ID,
  TEST_WEB_BUNDLE_ID,
  TEST_WEB_CLIENT_KEY,
} from "./setup.js";
import {
  CORS_EXPOSED_HEADERS,
  DASHBOARD_CORS_METHODS,
  SDK_CORS_ALLOWED_HEADERS,
  SDK_CORS_ROUTES,
  corsOptionsFor,
  decideCors,
  isSdkCorsRoute,
  normalizeCorsOrigins,
} from "../cors-policy.js";
import type { CorsDecision } from "../cors-policy.js";
import { registerHttpPlugins, registerRoutes } from "../http-layer.js";
import { resetRateLimitBuckets } from "../middleware/rate-limit.js";

const FOREIGN = "https://shop.example";
const UUID = "00000000-0000-4000-8000-000000000001";
const EXPOSED = CORS_EXPOSED_HEADERS.join(", ");

/** A concrete path for a route pattern. */
const pathFor = (url: string) => url.replace(":slug", "my-survey").replace(/:\w+/g, UUID);

const sdkRoutes = SDK_CORS_ROUTES.map((route) => ({ ...route, path: pathFor(route.fastifyUrl) }));

const preflightHeaders = (origin: string, method: string, requested = "authorization,content-type") => ({
  origin,
  "access-control-request-method": method,
  "access-control-request-headers": requested,
});

describe("decideCors", () => {
  const cfg = { corsOrigins: [TEST_DASHBOARD_ORIGIN], browserSdkCors: true };

  const cases: [description: string, method: string, url: string, expected: CorsDecision][] = [
    ["an SDK route", "POST", "/v1/ingest", "sdk"],
    ["a query string", "GET", "/v1/questionnaires/my-survey?bundle_id=a.b&x=%2F#y", "sdk"],
    ["a 64-character slug", "GET", `/v1/questionnaires/${"a".repeat(64)}`, "sdk"],
    ["a slug that only starts with count", "GET", "/v1/questionnaires/count-me", "sdk"],
    ["an attachment upload", "PUT", `/v1/ingest/attachment/${UUID}`, "sdk"],
    ["the dashboard count route", "GET", "/v1/questionnaires/count", "dashboard"],
    ["the dashboard count route with a query", "GET", "/v1/questionnaires/count?team_id=x", "dashboard"],
    ["a percent-encoded count", "GET", "/v1/questionnaires/coun%74", "dashboard"],
    ["count with an encoded #", "GET", "/v1/questionnaires/count%23x", "dashboard"],
    ["count with a raw #", "GET", "/v1/questionnaires/count#x", "dashboard"],
    ["a semicolon", "GET", "/v1/questionnaires/count;x", "dashboard"],
    ["a backslash", "GET", "/v1/questionnaires\\count", "dashboard"],
    ["an encoded slash", "POST", "/v1/ingest%2Fattachment", "dashboard"],
    ["an encoded SDK path", "POST", "/v1/inges%74", "dashboard"],
    ["an upper-case slug", "GET", "/v1/questionnaires/Abc", "dashboard"],
    ["a 65-character slug", "GET", `/v1/questionnaires/${"a".repeat(65)}`, "dashboard"],
    ["an empty slug", "GET", "/v1/questionnaires/", "dashboard"],
    ["a non-UUID attachment id", "PUT", "/v1/ingest/attachment/abc", "dashboard"],
    ["a trailing slash", "POST", "/v1/ingest/", "dashboard"],
    ["a double slash", "POST", "//v1/ingest", "dashboard"],
    ["an absolute URL", "POST", "http://api.example/v1/ingest", "dashboard"],
    ["a trailing newline", "POST", "/v1/ingest\n", "dashboard"],
    ["another method on an SDK path", "GET", "/v1/ingest", "dashboard"],
    ["HEAD on an SDK path", "HEAD", "/v1/questionnaires/my-survey", "dashboard"],
    ["a route outside the list", "GET", "/v1/projects", "dashboard"],
  ];

  it.each(cases)("%s: %s %s -> %s", (_description, method, url, expected) => {
    expect(decideCors({ origin: FOREIGN, method, accessControlRequestMethod: undefined, url }, cfg)).toBe(expected);
    // A preflight gets the answer of the request that it announces.
    expect(decideCors({ origin: FOREIGN, method: "OPTIONS", accessControlRequestMethod: method, url }, cfg)).toBe(expected);
  });

  const ingest = { method: "POST", accessControlRequestMethod: undefined, url: "/v1/ingest" };

  it("uses the dashboard policy without an origin, for a dashboard origin and with the switch off", () => {
    expect(decideCors({ ...ingest, origin: undefined }, cfg)).toBe("dashboard");
    expect(decideCors({ ...ingest, origin: TEST_DASHBOARD_ORIGIN }, cfg)).toBe("dashboard");
    expect(decideCors({ ...ingest, origin: FOREIGN }, { ...cfg, browserSdkCors: false })).toBe("dashboard");
  });

  it("matches the dashboard origin as an exact string", () => {
    for (const origin of [`${TEST_DASHBOARD_ORIGIN}.evil.example`, "https://localhost:3000", "null"]) {
      expect(decideCors({ ...ingest, origin }, cfg)).toBe("sdk");
    }
  });

  it("ignores Access-Control-Request-Method outside a preflight and needs it inside one", () => {
    const input = { origin: FOREIGN, url: "/v1/ingest" };
    expect(decideCors({ ...input, method: "DELETE", accessControlRequestMethod: "POST" }, cfg)).toBe("dashboard");
    expect(decideCors({ ...input, method: "OPTIONS", accessControlRequestMethod: undefined }, cfg)).toBe("dashboard");
  });
});

describe("isSdkCorsRoute", () => {
  it("rejects /v1/questionnaires/count", () => {
    expect(isSdkCorsRoute("GET", "/v1/questionnaires/count")).toBe(false);
  });

  it("accepts each listed route with its own method only", () => {
    for (const { method, path } of sdkRoutes) {
      const accepted = [...DASHBOARD_CORS_METHODS, "OPTIONS"].filter((candidate) => isSdkCorsRoute(candidate, path));
      // GET /v1/questionnaires/dismiss is the fetch of a questionnaire with the slug "dismiss".
      expect(accepted, path).toEqual(path === "/v1/questionnaires/dismiss" ? ["GET", "POST"] : [method]);
    }
  });
});

describe("corsOptionsFor", () => {
  it("never combines the wildcard origin with credentials", () => {
    expect(corsOptionsFor("sdk", "POST", { corsOrigins: [TEST_DASHBOARD_ORIGIN] })).toMatchObject({
      origin: "*",
      credentials: false,
    });
    expect(corsOptionsFor("dashboard", "POST", { corsOrigins: [TEST_DASHBOARD_ORIGIN] })).toMatchObject({
      origin: [TEST_DASHBOARD_ORIGIN],
      credentials: true,
    });
  });
});

describe("CORS configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    [undefined, ["http://localhost:3000"]],
    ["https://a.example", ["https://a.example"]],
    [" https://a.example/ , ,https://b.example", ["https://a.example", "https://b.example"]],
    ["https://a.example//", ["https://a.example/"]],
    ["*,https://a.example", ["https://a.example"]],
    ["*", []],
    ["", []],
  ])("normalizeCorsOrigins(%j) -> %j", (raw, expected) => {
    expect(normalizeCorsOrigins(raw)).toEqual(expected);
  });

  it.each([
    ["false", false],
    ["true", true],
    ["", true],
  ])("BROWSER_SDK_CORS_ENABLED=%j -> %s", async (value, expected) => {
    vi.stubEnv("BROWSER_SDK_CORS_ENABLED", value);
    vi.stubEnv("CORS_ORIGINS", "https://a.example/, *");
    vi.resetModules();
    const { config } = await import("../config.js");
    expect(config.browserSdkCors).toBe(expected);
    expect(config.corsOrigins).toEqual(["https://a.example"]);
  });
});

describe("CORS over HTTP", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await truncateAll();
    await seedTestData();
  });

  beforeEach(() => resetRateLimitBuckets());

  afterAll(async () => {
    await app.close();
  });

  const inject = (method: string, url: string, headers: Record<string, string>, target = app) =>
    target.inject({ method: method as "GET", url, headers });

  const ingest = (headers: Record<string, string> = {}, payload: Buffer | object = {}) =>
    app.inject({
      method: "POST",
      url: "/v1/ingest",
      headers: {
        origin: FOREIGN,
        authorization: `Bearer ${TEST_WEB_CLIENT_KEY}`,
        "content-type": "application/json",
        ...headers,
      },
      payload,
    });

  const event = { level: "info", message: "hello", session_id: TEST_SESSION_ID, environment: "web" };

  /** The production plugins and routes on a bare app, with a record of every registered route. */
  async function buildRecordedApp(browserSdkCors: boolean) {
    const recorded = Fastify({ logger: false });
    const routes: { method: HTTPMethods; url: string }[] = [];
    recorded.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) routes.push({ method, url: route.url });
    });
    recorded.decorate("db", app.db);
    recorded.decorate("databaseUrl", app.databaseUrl);
    recorded.decorate("emailService", app.emailService);
    recorded.decorate("jobRunner", app.jobRunner);
    recorded.decorate("notificationDispatcher", app.notificationDispatcher);
    await registerHttpPlugins(recorded, {
      jwtSecret: "test-secret",
      corsOrigins: [TEST_DASHBOARD_ORIGIN],
      browserSdkCors,
    });
    await registerRoutes(recorded);
    await recorded.ready();
    return { recorded, routes: routes.filter((route) => route.method !== "OPTIONS") };
  }

  it("every SDK CORS route is a registered route", () => {
    expect(SDK_CORS_ROUTES).toHaveLength(9);
    for (const { method, fastifyUrl } of SDK_CORS_ROUTES) {
      expect(app.hasRoute({ method, url: fastifyUrl }), `${method} ${fastifyUrl}`).toBe(true);
    }
  });

  it.each(sdkRoutes)("preflight from a foreign origin: $method $path", async ({ method, path }) => {
    const res = await inject("OPTIONS", path, preflightHeaders(FOREIGN, method));

    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-max-age"]).toBe("86400");
    expect(res.headers["access-control-allow-headers"]).toBe(SDK_CORS_ALLOWED_HEADERS.join(", "));
    expect(res.headers["access-control-allow-methods"]).toBe(method);
    expect(res.headers).not.toHaveProperty("access-control-allow-credentials");
  });

  it("opens only the listed routes to a foreign origin, and every route to the dashboard", async () => {
    const { recorded, routes } = await buildRecordedApp(true);
    const open = new Set<string>();
    try {
      expect(routes.length).toBeGreaterThan(100);
      for (const { method, url } of routes) {
        const path = pathFor(url);
        const name = `${method} ${url}`;

        const preflight = await inject("OPTIONS", path, preflightHeaders(FOREIGN, method), recorded);
        const actual = await inject(method, path, { origin: FOREIGN }, recorded);
        expect(actual.headers["access-control-allow-origin"], name).toBe(preflight.headers["access-control-allow-origin"]);
        if (preflight.headers["access-control-allow-origin"] !== undefined) {
          open.add(name);
          expect(preflight.headers, name).not.toHaveProperty("access-control-allow-credentials");
          expect(actual.headers, name).not.toHaveProperty("access-control-allow-credentials");
        }

        // The router decodes the first variant to the same route.
        const lastSegment = path.lastIndexOf("/") + 1;
        const encoded = `${path.slice(0, lastSegment)}%${path.charCodeAt(lastSegment).toString(16)}${path.slice(lastSegment + 1)}`;
        for (const variant of path === "/" ? [] : [encoded, `${path}/`]) {
          const res = await inject(method, variant, { origin: FOREIGN }, recorded);
          expect(res.headers, `${method} ${variant}`).not.toHaveProperty("access-control-allow-origin");
        }

        const dashboard = await inject("OPTIONS", path, preflightHeaders(TEST_DASHBOARD_ORIGIN, method, "x-anything"), recorded);
        expect(dashboard.statusCode, name).toBe(204);
        expect(dashboard.headers, name).toMatchObject({
          "access-control-allow-origin": TEST_DASHBOARD_ORIGIN,
          "access-control-allow-credentials": "true",
          "access-control-allow-methods": DASHBOARD_CORS_METHODS.join(", "),
          "access-control-allow-headers": "x-anything",
        });
        expect(dashboard.headers, name).not.toHaveProperty("access-control-max-age");
      }
    } finally {
      await recorded.close();
    }
    expect([...open].sort()).toEqual(SDK_CORS_ROUTES.map((route) => `${route.method} ${route.fastifyUrl}`).sort());
  });

  it.each([
    ["GET", "/v1/projects"],
    ["GET", "/v1/questionnaires/count"],
    ["GET", "/v1/questionnaires"],
    ["GET", "/v1/feedback"],
    ["GET", "/v1/teams/x"],
    ["GET", "/v1/auth/whoami"],
    ["POST", "/v1/import"],
    ["POST", "/v1/identity/attribution/apple-search-ads"],
    ["DELETE", "/v1/attachments/x"],
    ["POST", "/mcp"],
    ["GET", "/health"],
    ["DELETE", "/v1/ingest"],
    ["PATCH", "/v1/questionnaires/my-survey"],
    ["GET", "/v1/no-such-route"],
  ])("no allow-origin header for a foreign origin: %s %s", async (method, url) => {
    const actual = await inject(method, url, { origin: FOREIGN });
    const preflight = await inject("OPTIONS", url, preflightHeaders(FOREIGN, method));
    expect(actual.headers).not.toHaveProperty("access-control-allow-origin");
    expect(preflight.headers).not.toHaveProperty("access-control-allow-origin");
  });

  it("GET /v1/questionnaires/coun%74 from a foreign origin gets no allow-origin header", async () => {
    const headers = { origin: FOREIGN, authorization: `Bearer ${TEST_WEB_CLIENT_KEY}` };
    const encoded = await inject("GET", "/v1/questionnaires/coun%74", headers);
    const plain = await inject("GET", "/v1/questionnaires/count", headers);

    // Both reach the dashboard route, which refuses a client key.
    expect(encoded.statusCode).toBe(403);
    expect(encoded.json()).toEqual(plain.json());
    expect(encoded.headers).not.toHaveProperty("access-control-allow-origin");
  });

  it("answers a preflight with a query string", async () => {
    const res = await inject("OPTIONS", "/v1/questionnaires/my-survey?bundle_id=a.b", preflightHeaders(FOREIGN, "GET"));
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
  });

  it("preflight grants X-Owl-User-Id and no header outside the list", async () => {
    const res = await inject(
      "OPTIONS",
      "/v1/questionnaires/my-survey",
      preflightHeaders(FOREIGN, "GET", "authorization,x-owl-user-id,x-custom"),
    );
    const granted = String(res.headers["access-control-allow-headers"]);
    expect(granted).toContain("X-Owl-User-Id");
    expect(granted.toLowerCase()).not.toContain("x-custom");
  });

  it("accepts events from a foreign origin and exposes Retry-After and Date", async () => {
    const res = await ingest({}, { bundle_id: TEST_WEB_BUNDLE_ID, events: [event] });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 1 });
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-expose-headers"]).toBe(EXPOSED);
    expect(res.headers.vary).toContain("Origin");
    expect(res.headers).not.toHaveProperty("access-control-allow-credentials");
  });

  it("keeps the credentialed policy for the dashboard origin on an SDK route", async () => {
    const res = await ingest({ origin: TEST_DASHBOARD_ORIGIN }, { bundle_id: TEST_WEB_BUNDLE_ID, events: [event] });

    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(TEST_DASHBOARD_ORIGIN);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(res.headers["access-control-expose-headers"]).toBe(EXPOSED);
  });

  describe("error answers keep the CORS headers", () => {
    const gzip = { "content-encoding": "gzip" };

    it.each([
      ["401 unknown key", 401, () => ingest({ authorization: "Bearer owl_client_unknown" })],
      ["400 invalid body", 400, () => ingest()],
      ["403 bundle mismatch", 403, () => ingest({}, { bundle_id: TEST_BUNDLE_ID, events: [event] })],
      ["413 compressed body too large", 413, () => ingest(gzip, randomBytes(1024 * 1024 + 1))],
      ["413 decompressed body too large", 413, () => ingest(gzip, gzipSync(Buffer.alloc(2 * 1024 * 1024)))],
    ])("%s", async (_name, status, send) => {
      const res = await send();
      expect(res.statusCode).toBe(status);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["access-control-expose-headers"]).toBe(EXPOSED);
      expect(res.headers).not.toHaveProperty("access-control-allow-credentials");
    });

    it("429 rate limited", async () => {
      // A non-web key has the smallest bucket: 100 requests.
      const send = () => ingest({ authorization: `Bearer ${TEST_CLIENT_KEY}` });
      let res = await send();
      for (let i = 0; i < 150 && res.statusCode !== 429; i++) res = await send();

      expect(res.statusCode).toBe(429);
      expect(res.headers["retry-after"]).toBeDefined();
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["access-control-expose-headers"]).toBe(EXPOSED);
    });
  });

  it("closes the SDK routes to foreign origins when the switch is off", async () => {
    const { recorded } = await buildRecordedApp(false);
    try {
      for (const { method, path } of sdkRoutes) {
        const foreign = await inject("OPTIONS", path, preflightHeaders(FOREIGN, method), recorded);
        expect(foreign.headers, path).not.toHaveProperty("access-control-allow-origin");
        const dashboard = await inject("OPTIONS", path, preflightHeaders(TEST_DASHBOARD_ORIGIN, method), recorded);
        expect(dashboard.headers["access-control-allow-origin"], path).toBe(TEST_DASHBOARD_ORIGIN);
      }
    } finally {
      await recorded.close();
    }
  });

  it("serves a request without an Origin as before", async () => {
    const res = await inject("GET", "/health", {});
    expect(res.statusCode).toBe(200);
    expect(res.headers).not.toHaveProperty("access-control-allow-origin");

    const preflight = await inject("OPTIONS", "/v1/ingest", {});
    expect(preflight.statusCode).toBe(400);
    expect(preflight.body).toBe("Invalid Preflight Request");
  });
});
