import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import {
  buildApp,
  truncateAll,
  seedTestData,
  getToken,
  createUserAndGetToken,
  resolveTestDbUrl,
  TEST_CLIENT_KEY,
  TEST_BACKEND_CLIENT_KEY,
  TEST_ANDROID_CLIENT_KEY,
  TEST_WEB_CLIENT_KEY,
  TEST_IMPORT_KEY,
  TEST_AGENT_KEY,
} from "./setup.js";
import {
  assertTeamRole,
  isWebClientKey,
  requireAuth,
  requireKeyType,
  resetLastUsedWrites,
  LAST_USED_WRITE_INTERVAL_MS,
} from "../middleware/auth.js";
import type { ApiKeyContext, UserContext } from "../types.js";

let app: FastifyInstance;
/** Exposes the auth context and a key-type guarded route; the real app has no route that returns the context. */
let probe: FastifyInstance;
let testData: Awaited<ReturnType<typeof seedTestData>>;

beforeAll(async () => {
  app = await buildApp();
  probe = Fastify({ logger: false });
  probe.decorate("db", app.db);
  await probe.register(jwt, { secret: "test-secret" });
  probe.get("/context", { preHandler: requireAuth }, async (request) => ({
    auth: request.auth,
    is_web_client_key: isWebClientKey(request.auth),
  }));
  probe.get("/agent-only", { preHandler: [requireAuth, requireKeyType("agent")] }, async () => ({ ok: true }));
  await probe.ready();
});

beforeEach(async () => {
  await truncateAll();
  testData = await seedTestData();
  resetLastUsedWrites();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await probe.close();
  await app.close();
});

function get(target: FastifyInstance, url: string, token: string) {
  return target.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
}

describe("API key context", () => {
  it.each([
    ["apple client", TEST_CLIENT_KEY, "apple", false],
    ["android client", TEST_ANDROID_CLIENT_KEY, "android", false],
    ["backend client", TEST_BACKEND_CLIENT_KEY, "backend", false],
    ["web client", TEST_WEB_CLIENT_KEY, "web", true],
    ["apple import", TEST_IMPORT_KEY, "apple", false],
    ["team-wide agent", TEST_AGENT_KEY, null, false],
  ])("carries the app platform for the %s key", async (_name, key, platform, isWeb) => {
    const res = await get(probe, "/context", key);
    expect(res.statusCode).toBe(200);
    expect(res.json().auth.app_platform).toBe(platform);
    expect(res.json().is_web_client_key).toBe(isWeb);
  });

  it("keeps the key's own id, app and team after the join", async () => {
    const { auth } = (await get(probe, "/context", TEST_WEB_CLIENT_KEY)).json();
    const [key] = await app.db.query.apiKeys.findMany({
      where: (k, { eq }) => eq(k.secret, TEST_WEB_CLIENT_KEY),
    });
    expect(auth).toEqual({
      type: "api_key",
      key_id: key.id,
      key_type: "client",
      app_id: testData.webAppId,
      app_platform: "web",
      team_id: testData.teamId,
      created_by: testData.userId,
      permissions: ["events:write", "users:write"],
    });
  });
});

describe("isWebClientKey", () => {
  it("is true only for a client key of a web app", () => {
    const webClient = { type: "api_key", key_type: "client", app_platform: "web" } as ApiKeyContext;
    expect(isWebClientKey(webClient)).toBe(true);
    expect(isWebClientKey({ ...webClient, key_type: "import" })).toBe(false);
    expect(isWebClientKey({ ...webClient, key_type: "agent" })).toBe(false);
    expect(isWebClientKey({ ...webClient, app_platform: "apple" })).toBe(false);
    expect(isWebClientKey({ type: "user" } as UserContext)).toBe(false);
  });
});

describe("requireKeyType", () => {
  it.each([
    ["client", TEST_CLIENT_KEY],
    ["import", TEST_IMPORT_KEY],
  ])("rejects a %s key that is not listed", async (_name, key) => {
    const res = await get(probe, "/agent-only", key);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "This API key type cannot call this endpoint" });
  });

  it("passes a listed key type and every user", async () => {
    expect((await get(probe, "/agent-only", TEST_AGENT_KEY)).statusCode).toBe(200);
    expect((await get(probe, "/agent-only", await getToken(app))).statusCode).toBe(200);
  });

  it("leaves an unauthenticated request to requireAuth", async () => {
    expect((await get(probe, "/agent-only", "owl_agent_unknown")).statusCode).toBe(401);
  });
});

describe("assertTeamRole", () => {
  it("accepts an API key only for its own team", () => {
    const auth = { type: "api_key", team_id: "team-a" } as ApiKeyContext;
    expect(assertTeamRole(auth, "team-a", "owner")).toBeNull();
    expect(assertTeamRole(auth, "team-b", "member")).toBe("API key does not belong to this team");
  });

  it("still checks the role of a user", () => {
    const auth = {
      type: "user",
      team_memberships: [{ team_id: "team-a", role: "member" }],
    } as UserContext;
    expect(assertTeamRole(auth, "team-a", "member")).toBeNull();
    expect(assertTeamRole(auth, "team-a", "admin")).toBe("Requires admin role or higher");
    expect(assertTeamRole(auth, "team-b", "member")).toBe("Not a member of this team");
  });

  it("stops an API key from reading another team by id", async () => {
    const other = await createUserAndGetToken(app, "other-team@owlmetry.com");

    const own = await get(app, `/v1/teams/${testData.teamId}`, TEST_AGENT_KEY);
    expect(own.statusCode).toBe(200);

    const foreign = await get(app, `/v1/teams/${other.teamId}`, TEST_AGENT_KEY);
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json()).toEqual({ error: "API key does not belong to this team" });
  });
});

describe("last_used_at", () => {
  it("is written at most once per interval and per key", async () => {
    const update = vi.spyOn(app.db, "update");
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);

    await get(probe, "/context", TEST_CLIENT_KEY);
    await get(probe, "/context", TEST_CLIENT_KEY);
    expect(update).toHaveBeenCalledTimes(1);

    await get(probe, "/context", TEST_WEB_CLIENT_KEY);
    expect(update).toHaveBeenCalledTimes(2);

    now.mockReturnValue(start + LAST_USED_WRITE_INTERVAL_MS - 1);
    await get(probe, "/context", TEST_CLIENT_KEY);
    expect(update).toHaveBeenCalledTimes(2);

    now.mockReturnValue(start + LAST_USED_WRITE_INTERVAL_MS);
    await get(probe, "/context", TEST_CLIENT_KEY);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it("reaches the database", async () => {
    await get(probe, "/context", TEST_CLIENT_KEY);
    await vi.waitFor(async () => {
      const [key] = await app.db.query.apiKeys.findMany({
        where: (k, { eq }) => eq(k.secret, TEST_CLIENT_KEY),
      });
      expect(key.last_used_at).toBeInstanceOf(Date);
    });
  });
});

describe("resolveTestDbUrl", () => {
  it("defaults to the shared throwaway database", () => {
    expect(new URL(resolveTestDbUrl(undefined)).pathname).toBe("/owlmetry_test");
    expect(resolveTestDbUrl("")).toBe(resolveTestDbUrl(undefined));
  });

  it("accepts an isolated test database", () => {
    const url = "postgres://user:pw@localhost:5432/owlmetry_test_m1?sslmode=disable";
    expect(resolveTestDbUrl(url)).toBe(url);
  });

  it.each([
    "postgres://localhost:5432/owlmetry",
    "postgres://localhost:5432/postgres",
    "postgres://localhost:5432/",
    "postgres://localhost:5432/owlmetry?application_name=owlmetry_test",
  ])("rejects %s", (url) => {
    expect(() => resolveTestDbUrl(url)).toThrow('must start with "owlmetry_test"');
  });
});
