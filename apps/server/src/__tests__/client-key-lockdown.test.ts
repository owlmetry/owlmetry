import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import type { AppPlatform } from "@owlmetry/shared";
import {
  buildApp,
  truncateAll,
  seedTestData,
  insertAppUser,
  getToken,
  createUserAndGetToken,
  createAgentKey,
  TEST_CLIENT_KEY,
  TEST_ANDROID_CLIENT_KEY,
  TEST_BACKEND_CLIENT_KEY,
  TEST_WEB_CLIENT_KEY,
  TEST_IMPORT_KEY,
  TEST_AGENT_KEY,
  TEST_BUNDLE_ID,
  TEST_WEB_BUNDLE_ID,
  TEST_SESSION_ID,
  TEST_DB_URL,
} from "./setup.js";

const MIB = 1024 * 1024;
const WRONG_KEY_TYPE = { error: "This API key type cannot call this endpoint" };

let app: FastifyInstance;
let sql: postgres.Sql;
let testData: Awaited<ReturnType<typeof seedTestData>>;

beforeAll(async () => {
  app = await buildApp();
  sql = postgres(TEST_DB_URL, { max: 1 });
});

beforeEach(async () => {
  await truncateAll();
  testData = await seedTestData();
});

afterAll(async () => {
  await sql.end();
  await app.close();
});

function call(method: "GET" | "POST" | "DELETE", url: string, token: string, payload?: object) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
}

const anonId = () => `owl_anon_${randomUUID()}`;

async function appUserRow(projectId: string, userId: string) {
  const [row] = await sql`SELECT * FROM app_users WHERE project_id = ${projectId} AND user_id = ${userId}`;
  return row;
}

/**
 * Runs `request` while another transaction holds the uncommitted writes of
 * `hold`, then commits once the request waits for them. The request's own reads
 * miss those rows, so its INSERT takes the ON CONFLICT branch.
 */
async function raceAgainst<T>(hold: (tx: postgres.Sql) => Promise<unknown>, request: () => PromiseLike<T>): Promise<T> {
  // One connection, so BEGIN and COMMIT frame every query of `hold`.
  const holder = postgres(TEST_DB_URL, { max: 1 });
  try {
    await holder`BEGIN`;
    await hold(holder);
    const response = Promise.resolve(request());
    await vi.waitFor(async () => {
      const waiting = await sql`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      expect(waiting).toHaveLength(1);
    }, { timeout: 5000 });
    await holder`COMMIT`;
    return await response;
  } finally {
    await holder.end();
  }
}

describe("team routes", () => {
  const paths = ["", "/members", "/invitations"];

  it.each(paths)("GET /v1/teams/:teamId%s rejects client and import keys", async (path) => {
    for (const key of [TEST_CLIENT_KEY, TEST_WEB_CLIENT_KEY, TEST_IMPORT_KEY]) {
      const res = await call("GET", `/v1/teams/${testData.teamId}${path}`, key);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual(WRONG_KEY_TYPE);
    }
  });

  it.each(paths)("GET /v1/teams/:teamId%s is limited to the caller's own team", async (path) => {
    const url = `/v1/teams/${testData.teamId}${path}`;
    const other = await createUserAndGetToken(app, "other-team@owlmetry.com");
    const otherAgentKey = await createAgentKey(app, other.token, other.teamId, ["apps:read"]);

    expect((await call("GET", url, TEST_AGENT_KEY)).statusCode).toBe(200);
    expect((await call("GET", url, await getToken(app))).statusCode).toBe(200);
    expect((await call("GET", url, otherAgentKey)).statusCode).toBe(403);
    expect((await call("GET", url, other.token)).statusCode).toBe(403);
  });
});

describe("DELETE /v1/attachments/:id", () => {
  let url: string;

  beforeEach(async () => {
    const reserved = await reserve(TEST_CLIENT_KEY);
    url = `/v1/attachments/${reserved.json().attachment_id}`;
  });

  it("rejects client keys and agent keys without issues:write", async () => {
    for (const key of [TEST_CLIENT_KEY, TEST_AGENT_KEY]) {
      const res = await call("DELETE", url, key);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Missing permission: issues:write" });
    }
    const [row] = await sql`SELECT deleted_at FROM event_attachments`;
    expect(row.deleted_at).toBeNull();
  });

  it("rejects a client key even when it holds issues:write", async () => {
    await sql`UPDATE api_keys SET permissions = '["issues:write"]'::jsonb WHERE secret = ${TEST_CLIENT_KEY}`;
    const res = await call("DELETE", url, TEST_CLIENT_KEY);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(WRONG_KEY_TYPE);
  });

  it("lets an agent key with issues:write delete", async () => {
    const agentKey = await createAgentKey(app, await getToken(app), testData.teamId, ["issues:write"]);
    expect((await call("DELETE", url, agentKey)).statusCode).toBe(200);
    const [row] = await sql`SELECT deleted_at FROM event_attachments`;
    expect(row.deleted_at).toBeInstanceOf(Date);
  });

  it("lets a user delete", async () => {
    expect((await call("DELETE", url, await getToken(app))).statusCode).toBe(200);
  });
});

describe("POST /v1/projects/:projectId/ads/sync", () => {
  it("rejects client and import keys and accepts an agent key", async () => {
    const url = `/v1/projects/${testData.projectId}/ads/sync`;
    for (const key of [TEST_CLIENT_KEY, TEST_WEB_CLIENT_KEY, TEST_IMPORT_KEY]) {
      const res = await call("POST", url, key);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual(WRONG_KEY_TYPE);
    }
    expect(await sql`SELECT 1 FROM job_runs`).toHaveLength(0);

    const agentKey = await createAgentKey(app, await getToken(app), testData.teamId, ["users:write"]);
    const res = await call("POST", url, agentKey);
    expect(res.statusCode).toBe(200);
    expect(res.json().syncing).toBe(true);
  });
});

describe("POST /v1/identity/attribution/:source", () => {
  const url = "/v1/identity/attribution/apple-search-ads";
  const body = { user_id: "user-1", attribution_token: "token" };

  it.each([
    ["web", TEST_WEB_CLIENT_KEY],
    ["android", TEST_ANDROID_CLIENT_KEY],
    ["backend", TEST_BACKEND_CLIENT_KEY],
  ])("rejects a %s client key before any other work", async (_platform, key) => {
    // The seeded android key has no users:write, which would hide the platform check.
    await sql`UPDATE api_keys SET permissions = '["events:write", "users:write"]'::jsonb WHERE secret = ${key}`;
    for (const [target, payload] of [
      [url, body],
      [url, { ...body, dev_mock: "attributed" }],
      [url, undefined],
      ["/v1/identity/attribution/unknown", body],
    ] as const) {
      const res = await call("POST", target, key, payload);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Attribution is not available for this app platform" });
    }
    expect(await sql`SELECT 1 FROM app_users`).toHaveLength(0);
  });

  it("still serves an apple client key", async () => {
    const res = await call("POST", url, TEST_CLIENT_KEY, { ...body, dev_mock: "attributed" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ attributed: true, pending: false });
    const row = await appUserRow(testData.projectId, "user-1");
    expect(row.properties.attribution_source).toBe("apple_search_ads");
  });
});

describe("POST /v1/identity/properties", () => {
  const url = "/v1/identity/properties";
  const setProperties = (key: string, user_id: string, properties: Record<string, string>) =>
    call("POST", url, key, { user_id, properties });

  it.each([
    ["apple", TEST_CLIENT_KEY],
    ["web", TEST_WEB_CLIENT_KEY],
  ])("writes for a %s client key without returning the stored map", async (_platform, key) => {
    await setProperties(key, "user-1", { plan: "pro" });
    const read = await setProperties(key, "user-1", {});
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ updated: true, properties: {} });

    const list = await call("GET", "/v1/app-users", TEST_AGENT_KEY);
    expect(list.json().users).toMatchObject([{ user_id: "user-1", properties: { plan: "pro" } }]);
  });

  it("still returns the merged map to an import key", async () => {
    await setProperties(TEST_IMPORT_KEY, "user-1", { plan: "pro" });
    const res = await setProperties(TEST_IMPORT_KEY, "user-1", { role: "admin" });
    expect(res.json()).toEqual({ updated: true, properties: { plan: "pro", role: "admin" } });
  });

  it.each(["_questionnaires_dismissed_at", "rc_subscriber", "asa_campaign_id", "attribution_source"])(
    "stops a web client key from setting or deleting %s",
    async (reserved) => {
      await insertAppUser(testData.webProjectId, "user-1", { properties: { [reserved]: "original" } });
      for (const value of ["forged", ""]) {
        const res = await setProperties(TEST_WEB_CLIENT_KEY, "user-1", { plan: "pro", [reserved]: value });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({
          error: `Property key "${reserved}" is reserved and cannot be written with a web client key`,
        });
      }
      const row = await appUserRow(testData.webProjectId, "user-1");
      expect(row.properties).toEqual({ [reserved]: "original" });
    },
  );

  it("lets an apple client key write reserved keys and a web key write similar ones", async () => {
    const reserved = { attribution_source: "none", asa_campaign_id: "1", rc_subscriber: "true" };
    expect((await setProperties(TEST_CLIENT_KEY, "user-1", reserved)).statusCode).toBe(200);
    expect((await appUserRow(testData.projectId, "user-1")).properties).toEqual(reserved);

    const similar = { attribution_source_note: "a", rcx: "b", my_rc_id: "c" };
    expect((await setProperties(TEST_WEB_CLIENT_KEY, "user-1", similar)).statusCode).toBe(200);
  });

  it("answers 400 for a missing body and for an over-long user_id", async () => {
    const missing = await call("POST", url, TEST_CLIENT_KEY);
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toEqual({ error: "user_id is required" });

    const tooLong = await setProperties(TEST_CLIENT_KEY, "u".repeat(256), { plan: "pro" });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json()).toEqual({ error: "user_id must be at most 255 characters" });

    expect((await setProperties(TEST_CLIENT_KEY, "u".repeat(255), { plan: "pro" })).statusCode).toBe(200);
  });

  it.each([
    ["apple", TEST_CLIENT_KEY, "projectId"],
    ["web", TEST_WEB_CLIENT_KEY, "webProjectId"],
  ] as const)("follows a claimed anonymous id for a %s key", async (_platform, key, project) => {
    const anon = anonId();
    await insertAppUser(testData[project], "real-user", {
      claimedFrom: [anon],
      properties: { keep: "1", drop: "1" },
    });

    const res = await setProperties(key, anon, { plan: "pro", drop: "" });
    expect(res.statusCode).toBe(200);
    expect((await appUserRow(testData[project], "real-user")).properties).toEqual({ keep: "1", plan: "pro" });
    expect(await appUserRow(testData[project], anon)).toBeUndefined();
  });
});

describe("POST /v1/identity/claim", () => {
  const url = "/v1/identity/claim";
  const LIMIT_ERROR = { error: "Too many anonymous ids are linked to this user" };
  const claim = (key: string, anonymous_id: string, user_id = "real-user") =>
    call("POST", url, key, { anonymous_id, user_id });

  it("answers 400 for a missing body", async () => {
    const res = await call("POST", url, TEST_CLIENT_KEY);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "anonymous_id is required" });
  });

  it.each([
    ["apple", TEST_CLIENT_KEY],
    ["backend", TEST_BACKEND_CLIENT_KEY],
    ["web", TEST_WEB_CLIENT_KEY],
    ["import", TEST_IMPORT_KEY],
  ])("caps both ids at 255 characters for a %s key", async (_name, key) => {
    const longAnon = await claim(key, "owl_anon_".padEnd(300, "a"));
    expect(longAnon.statusCode).toBe(400);
    expect(longAnon.json()).toEqual({ error: "anonymous_id must be at most 255 characters" });

    const longUser = await claim(key, anonId(), "u".repeat(256));
    expect(longUser.statusCode).toBe(400);
    expect(longUser.json()).toEqual({ error: "user_id must be at most 255 characters" });
  });

  it("requires a UUID suffix from a web key only", async () => {
    for (const anon of ["owl_anon_visitor", `${anonId()}0`]) {
      const res = await claim(TEST_WEB_CLIENT_KEY, anon);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'anonymous_id must be "owl_anon_" followed by a UUID' });
    }
    expect((await claim(TEST_CLIENT_KEY, "owl_anon_visitor")).statusCode).toBe(200);
  });

  it("accepts the upper-case UUID of the Swift SDK", async () => {
    const upper = `owl_anon_${randomUUID().toUpperCase()}`;
    expect((await claim(TEST_CLIENT_KEY, upper)).statusCode).toBe(200);
    expect((await claim(TEST_WEB_CLIENT_KEY, upper)).statusCode).toBe(200);
  });

  it("stops a web key at 500 linked ids and leaves the rest to other keys", async () => {
    const linked = Array.from({ length: 499 }, anonId);
    await insertAppUser(testData.webProjectId, "real-user", { claimedFrom: linked });
    expect((await claim(TEST_WEB_CLIENT_KEY, anonId())).statusCode).toBe(200);
    const before = await appUserRow(testData.webProjectId, "real-user");
    expect(before.claimed_from).toHaveLength(500);

    const res = await claim(TEST_WEB_CLIENT_KEY, anonId());
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(LIMIT_ERROR);
    expect(await appUserRow(testData.webProjectId, "real-user")).toEqual(before);
    expect((await claim(TEST_WEB_CLIENT_KEY, linked[0])).statusCode).toBe(200);

    // The same user can still claim through a mobile app of the project.
    await sql`UPDATE apps SET project_id = ${testData.webProjectId} WHERE id = ${testData.appId}`;
    expect((await claim(TEST_CLIENT_KEY, anonId())).statusCode).toBe(200);
    expect((await appUserRow(testData.webProjectId, "real-user")).claimed_from).toHaveLength(501);
  });

  describe("at the cap of 1000 linked ids", () => {
    const full = Array.from({ length: 1000 }, anonId);

    it("accepts the 1000th id, then answers 409 and changes nothing", async () => {
      await insertAppUser(testData.projectId, "real-user", { claimedFrom: full.slice(1) });
      expect((await claim(TEST_CLIENT_KEY, anonId())).statusCode).toBe(200);
      const before = await appUserRow(testData.projectId, "real-user");
      expect(before.claimed_from).toHaveLength(1000);

      const extra = anonId();
      await call("POST", "/v1/ingest", TEST_CLIENT_KEY, {
        bundle_id: TEST_BUNDLE_ID,
        events: [{ level: "info", message: "hi", session_id: TEST_SESSION_ID, user_id: extra }],
      });
      const res = await claim(TEST_CLIENT_KEY, extra);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(LIMIT_ERROR);
      expect(await appUserRow(testData.projectId, "real-user")).toEqual(before);
      expect(await sql`SELECT user_id FROM events`).toEqual([{ user_id: extra }]);
    });

    it("keeps a repeated claim idempotent", async () => {
      await insertAppUser(testData.projectId, "real-user", { claimedFrom: full });
      const res = await claim(TEST_CLIENT_KEY, full[0]);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ claimed: true, events_reassigned_count: 0 });
    });

    it.each([
      ["apple", 1000, 409, TEST_CLIENT_KEY, "projectId"],
      ["apple", 999, 200, TEST_CLIENT_KEY, "projectId"],
      ["web", 500, 409, TEST_WEB_CLIENT_KEY, "webProjectId"],
      ["web", 499, 200, TEST_WEB_CLIENT_KEY, "webProjectId"],
    ] as const)("guards the ON CONFLICT branch for a %s key: %i linked ids -> %i", async (_name, count, status, key, project) => {
      const extra = anonId();
      const res = await raceAgainst(
        (tx) => tx`
          INSERT INTO app_users (project_id, user_id, is_anonymous, claimed_from)
          VALUES (${testData[project]}, 'real-user', false, ${tx.json(full.slice(0, count))})
        `,
        () => claim(key, extra),
      );
      expect(res.statusCode).toBe(status);
      const { claimed_from } = await appUserRow(testData[project], "real-user");
      expect(claimed_from).toHaveLength(status === 200 ? count + 1 : count);
      expect(claimed_from.includes(extra)).toBe(status === 200);
    });
  });
});

function reserve(key: string, overrides: { user_id?: string; size_bytes?: number } = {}) {
  return call("POST", "/v1/ingest/attachment", key, {
    client_event_id: randomUUID(),
    original_filename: "input.bin",
    content_type: "application/octet-stream",
    size_bytes: 64,
    sha256: "0".repeat(64),
    ...overrides,
  });
}

describe("POST /v1/ingest/attachment", () => {
  it("requires user_id from a web key", async () => {
    const res = await reserve(TEST_WEB_CLIENT_KEY);
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("invalid_request");
    expect((await reserve(TEST_WEB_CLIENT_KEY, { user_id: "user-1" })).statusCode).toBe(201);
  });

  it("caps one file of a web key at 10 MiB", async () => {
    const atCap = await reserve(TEST_WEB_CLIENT_KEY, { user_id: "user-1", size_bytes: 10 * MIB });
    expect(atCap.statusCode).toBe(201);

    const over = await reserve(TEST_WEB_CLIENT_KEY, { user_id: "user-1", size_bytes: 10 * MIB + 1 });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toEqual({
      code: "invalid_request",
      message: "Attachments from web apps are limited to 10485760 bytes",
    });
  });

  it("caps the pending bytes of a web app at 100 MiB", async () => {
    const insertPending = (appId: string, projectId: string) => sql`
      INSERT INTO event_attachments (project_id, app_id, user_id, original_filename, content_type, size_bytes, sha256, storage_path)
      SELECT ${projectId}, ${appId}, 'user-' || n, 'f', 'text/plain', ${10 * MIB}, '', '' FROM generate_series(1, 10) n
    `;
    // Another app's pending rows do not count.
    await insertPending(testData.appId, testData.projectId);
    expect((await reserve(TEST_WEB_CLIENT_KEY, { user_id: "new-user" })).statusCode).toBe(201);
    await sql`DELETE FROM event_attachments`;

    await insertPending(testData.webAppId, testData.webProjectId);
    const res = await reserve(TEST_WEB_CLIENT_KEY, { user_id: "new-user" });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toEqual({
      code: "quota_exhausted",
      message: "Too many attachment uploads are pending for this app",
    });

    // An uploaded row and a deleted row are not pending.
    await sql`UPDATE event_attachments SET uploaded_at = NOW() WHERE user_id = 'user-1'`;
    expect((await reserve(TEST_WEB_CLIENT_KEY, { user_id: "new-user" })).statusCode).toBe(201);
    await sql`UPDATE event_attachments SET uploaded_at = NULL WHERE user_id = 'user-1'`;
    await sql`UPDATE event_attachments SET deleted_at = NOW() WHERE user_id = 'user-2'`;
    expect((await reserve(TEST_WEB_CLIENT_KEY, { user_id: "new-user" })).statusCode).toBe(201);
  });

  it("hides the usage numbers from a web key only", async () => {
    await sql`UPDATE projects SET attachment_user_quota_bytes = 100`;
    const webUser = await reserve(TEST_WEB_CLIENT_KEY, { user_id: "user-1", size_bytes: 101 });
    expect(webUser.statusCode).toBe(413);
    expect(webUser.json()).toEqual({
      code: "user_quota_exhausted",
      message: "User attachment quota would be exceeded",
    });
    const appleUser = await reserve(TEST_CLIENT_KEY, { user_id: "user-1", size_bytes: 101 });
    expect(appleUser.statusCode).toBe(413);
    expect(appleUser.json()).toMatchObject({ user_quota_bytes: 100, user_used_bytes: 0 });

    await sql`UPDATE projects SET attachment_user_quota_bytes = NULL, attachment_project_quota_bytes = 100`;
    const webProject = await reserve(TEST_WEB_CLIENT_KEY, { user_id: "user-1", size_bytes: 101 });
    expect(webProject.statusCode).toBe(413);
    expect(webProject.json()).toEqual({
      code: "quota_exhausted",
      message: "Project attachment quota would be exceeded",
    });
    const appleProject = await reserve(TEST_CLIENT_KEY, { size_bytes: 101 });
    expect(appleProject.json()).toMatchObject({ quota_bytes: 100, used_bytes: 0 });
  });

  it("lets an apple key reserve 50 MiB without user_id, past the web limits", async () => {
    for (let i = 0; i < 3; i++) {
      expect((await reserve(TEST_CLIENT_KEY, { size_bytes: 50 * MIB })).statusCode).toBe(201);
    }
  });
});

describe("questionnaires of a user who is active in several apps", () => {
  const url = "/v1/questionnaires/survey";
  const ALREADY_RESPONDED = { error: "Already responded", reason: "already_responded" };
  // All three apps live in the web app's project.
  const web = { key: TEST_WEB_CLIENT_KEY, bundle_id: TEST_WEB_BUNDLE_ID };
  const apple = { key: "owl_client_" + "2".repeat(46), bundle_id: "com.owlmetry.sibling.apple" };
  const android = { key: "owl_client_" + "3".repeat(46), bundle_id: "com.owlmetry.sibling.android" };
  type Caller = typeof web;

  async function insertSiblingApp(caller: Caller, platform: AppPlatform): Promise<string> {
    const { teamId, webProjectId, userId } = testData;
    const [row] = await sql`
      INSERT INTO apps (team_id, project_id, name, platform, bundle_id)
      VALUES (${teamId}, ${webProjectId}, ${platform}, ${platform}, ${caller.bundle_id})
      RETURNING id
    `;
    await sql`
      INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
      VALUES (${caller.key}, 'client', ${row.id}, ${teamId}, ${platform}, ${userId}, '["events:write"]'::jsonb)
    `;
    return row.id;
  }

  let questionnaireId: string;
  let appleAppId: string;

  beforeEach(async () => {
    appleAppId = await insertSiblingApp(apple, "apple");
    await insertSiblingApp(android, "android");
    const schema = {
      version: 1,
      questions: [{ id: "q_text", type: "text", title: "Tell us", required: true, multiline: false }],
    };
    const [row] = await sql`
      INSERT INTO questionnaires (project_id, slug, name, schema, is_active)
      VALUES (${testData.webProjectId}, 'survey', 'Survey', ${sql.json(schema)}, true)
      RETURNING id
    `;
    questionnaireId = row.id;
  });

  const fetchAs = (caller: Caller, query = "") =>
    call("GET", `${url}?bundle_id=${caller.bundle_id}&user_id=user-1${query}`, caller.key);
  const saveAs = (caller: Caller, text: string, is_complete = false) =>
    call("POST", `${url}/responses`, caller.key, {
      bundle_id: caller.bundle_id,
      user_id: "user-1",
      answers: { q_text: text },
      is_complete,
    });
  const storedResponses = () => sql`SELECT answers, submitted_at FROM questionnaire_responses`;

  it("hides another app's draft from a web key", async () => {
    expect((await saveAs(apple, "private")).statusCode).toBe(201);

    expect((await fetchAs(web)).json()).toEqual({ eligible: false, reason: "already_responded" });

    const forced = await fetchAs(web, "&force=true");
    expect(forced.json().eligible).toBe(true);
    expect(forced.json()).not.toHaveProperty("in_progress");
  });

  it("stops a web key from changing or submitting another app's draft", async () => {
    await saveAs(apple, "private");
    for (const isComplete of [false, true]) {
      const res = await saveAs(web, "forged", isComplete);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(ALREADY_RESPONDED);
    }
    expect(await storedResponses()).toEqual([{ answers: { q_text: "private" }, submitted_at: null }]);
  });

  it("stops a web key that races the other app's first save", async () => {
    const res = await raceAgainst(
      (tx) => tx`
        INSERT INTO questionnaire_responses (questionnaire_id, slug, app_id, project_id, user_id, answers, status)
        VALUES (${questionnaireId}, 'survey', ${appleAppId}, ${testData.webProjectId}, 'user-1', '{"q_text": "private"}'::jsonb, 'draft')
      `,
      () => saveAs(web, "forged"),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(ALREADY_RESPONDED);
    expect(await storedResponses()).toEqual([{ answers: { q_text: "private" }, submitted_at: null }]);
  });

  /** The web key must neither see nor change the answers that the apple app saved. */
  async function expectLockedForWeb() {
    expect((await fetchAs(web)).json()).toEqual({ eligible: false, reason: "already_responded" });
    const forced = await fetchAs(web, "&force=true");
    expect(forced.json().eligible).toBe(true);
    expect(forced.json()).not.toHaveProperty("in_progress");
    for (const isComplete of [false, true]) {
      const res = await saveAs(web, "forged", isComplete);
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(ALREADY_RESPONDED);
    }
    expect(await storedResponses()).toEqual([{ answers: { q_text: "private" }, submitted_at: null }]);
  }

  it("locks a web draft for the web key once another app saves into it", async () => {
    const seeded = await call("POST", `${url}/responses`, web.key, {
      bundle_id: web.bundle_id,
      user_id: "user-1",
      answers: {},
      is_complete: false,
    });
    expect(seeded.statusCode).toBe(201);
    expect((await saveAs(apple, "private")).statusCode).toBe(200);
    expect(await sql`SELECT app_id FROM questionnaire_responses`).toEqual([{ app_id: appleAppId }]);

    await expectLockedForWeb();

    expect((await fetchAs(apple)).json().in_progress.answers).toEqual({ q_text: "private" });
    expect((await saveAs(apple, "final", true)).json().was_submitted).toBe(true);
  });

  it("takes over a web draft that was inserted during the other app's first save", async () => {
    const res = await raceAgainst(
      (tx) => tx`
        INSERT INTO questionnaire_responses (questionnaire_id, slug, app_id, project_id, user_id, answers, status)
        VALUES (${questionnaireId}, 'survey', ${testData.webAppId}, ${testData.webProjectId}, 'user-1', '{}'::jsonb, 'draft')
      `,
      () => saveAs(apple, "private"),
    );
    expect(res.statusCode).toBe(201);
    await expectLockedForWeb();
  });

  it.each([false, true])("stops a web save (is_complete=%s) that races the takeover of its draft", async (isComplete) => {
    await saveAs(web, "draft");
    const res = await raceAgainst(
      (tx) => tx`UPDATE questionnaire_responses SET app_id = ${appleAppId}, answers = '{"q_text": "private"}'::jsonb`,
      () => saveAs(web, "forged", isComplete),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(ALREADY_RESPONDED);
    expect(await storedResponses()).toEqual([{ answers: { q_text: "private" }, submitted_at: null }]);
  });

  it("lets a web key resume and submit its own draft", async () => {
    await saveAs(web, "draft");
    expect((await fetchAs(web)).json().in_progress.answers).toEqual({ q_text: "draft" });
    const submit = await saveAs(web, "final", true);
    expect(submit.statusCode).toBe(200);
    expect(submit.json().was_submitted).toBe(true);
  });

  it("lets an apple key resume a draft of another app", async () => {
    await saveAs(android, "draft");
    expect((await fetchAs(apple)).json().in_progress.answers).toEqual({ q_text: "draft" });
    expect((await saveAs(apple, "final", true)).statusCode).toBe(200);
    // Only a web draft moves: the response stays attributed to the app that started it.
    const [row] = await sql`
      SELECT platform FROM questionnaire_responses JOIN apps ON apps.id = questionnaire_responses.app_id
    `;
    expect(row.platform).toBe("android");
  });
});
