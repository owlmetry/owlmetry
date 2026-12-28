import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import { ensurePartitionsForDates } from "@owlmetry/db";
import { buildApp, truncateAll, seedTestData, TEST_DB_URL, TEST_WEB_CLIENT_KEY } from "./setup.js";
import { resetRateLimitBuckets } from "../middleware/rate-limit.js";

/**
 * Posts the exact bodies that the browser SDK produces. The files in
 * golden/browser-sdk are byte-for-byte copies of tests/golden in the
 * owlmetry-browser repo: change them only together with that repo.
 */
const golden = (name: string) =>
  readFileSync(new URL(`./golden/browser-sdk/body.${name}.json`, import.meta.url), "utf8");

/** Values that the golden bodies pin. */
const BUNDLE_ID = "app.example.com";
const ANONYMOUS_ID = "owl_anon_99999999-8888-4777-8666-555555555555";
const USER_ID = "user_12345";
const EVENT_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const EVENT_TIME = new Date("2026-06-04T12:34:56.789Z");

let app: FastifyInstance;
let sql: postgres.Sql;
let testData: Awaited<ReturnType<typeof seedTestData>>;

beforeAll(async () => {
  app = await buildApp();
  sql = postgres(TEST_DB_URL, { max: 1, onnotice: () => {} });
  await ensurePartitionsForDates(sql, [EVENT_TIME]);
});

beforeEach(async () => {
  // The ingest body has a fixed timestamp, and ingest rejects events older than 30 days.
  vi.useFakeTimers({ toFake: ["Date"], now: EVENT_TIME.getTime() + 1000 });
  resetRateLimitBuckets();
  await truncateAll();
  testData = await seedTestData();
  await sql`UPDATE apps SET bundle_id = ${BUNDLE_ID} WHERE id = ${testData.webAppId}`;
});

afterEach(() => {
  vi.useRealTimers();
  resetRateLimitBuckets();
});

afterAll(async () => {
  await sql.end();
  await app.close();
});

function post(url: string, body: string) {
  return app.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${TEST_WEB_CLIENT_KEY}`, "content-type": "application/json" },
    payload: body,
  });
}

describe("browser SDK golden bodies", () => {
  it("ingest: stores the full and the minimal event", async () => {
    const res = await post("/v1/ingest", golden("ingest"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: 2, rejected: 0 });

    const [minimal, full] = await sql`SELECT * FROM events ORDER BY level::text`;
    const shared = {
      app_id: testData.webAppId,
      client_event_id: EVENT_ID,
      session_id: SESSION_ID,
      user_id: ANONYMOUS_ID,
      message: "hello world",
      environment: "web",
      sdk_name: "owlmetry-browser",
      sdk_version: "0.1.0",
      device_model: "Chrome 131 (Desktop)",
      locale: "en_US",
      timestamp: EVENT_TIME,
    };
    expect(full).toMatchObject({
      ...shared,
      level: "warn",
      source_module: "checkout",
      screen_name: "/cart",
      custom_attributes: { color: "blue", _connection: "wifi" },
      os_version: "macOS 14.5",
      app_version: "1.2.3",
      build_number: "108",
      preferred_language: "en-US",
      is_dev: true,
    });
    expect(minimal).toMatchObject({
      ...shared,
      level: "info",
      source_module: null,
      screen_name: null,
      custom_attributes: null,
      os_version: "macOS",
      app_version: null,
      build_number: null,
      preferred_language: null,
      is_dev: false,
    });

    const [webApp] = await sql`SELECT supported_languages FROM apps WHERE id = ${testData.webAppId}`;
    expect(webApp.supported_languages).toEqual(["de", "en"]);
  });

  it("ingest: a retry of the same body stores nothing twice", async () => {
    await post("/v1/ingest", golden("ingest"));
    const retry = await post("/v1/ingest", golden("ingest"));
    expect(retry.json()).toEqual({ accepted: 0, rejected: 0 });
    expect(await sql`SELECT 1 FROM events`).toHaveLength(2);
  });

  it("claim: moves the anonymous events to the user", async () => {
    await post("/v1/ingest", golden("ingest"));
    const res = await post("/v1/identity/claim", golden("claim"));
    expect(res.statusCode).toBe(200);
    expect(await sql`SELECT DISTINCT user_id FROM events`).toEqual([{ user_id: USER_ID }]);
  });

  it("properties: stores the property on the user", async () => {
    const res = await post("/v1/identity/properties", golden("properties"));
    expect(res.statusCode).toBe(200);
    expect(await sql`SELECT user_id, properties FROM app_users`).toEqual([
      { user_id: USER_ID, properties: { plan: "premium" } },
    ]);
  });

  it("feedback: stores the message and its context", async () => {
    const res = await post("/v1/feedback", golden("feedback"));
    expect(res.statusCode).toBe(201);
    const [row] = await sql`SELECT * FROM feedback`;
    expect(row).toMatchObject({
      message: "trimmed text",
      session_id: SESSION_ID,
      user_id: USER_ID,
      submitter_name: "Jane",
      submitter_email: "jane@example.com",
      app_version: "1.2.3",
      sdk_name: "owlmetry-browser",
      sdk_version: "0.1.0",
      environment: "web",
      device_model: "Chrome 131 (Desktop)",
      os_version: "macOS 14.5",
      is_dev: false,
    });
  });

  it("attachment reserve: returns an upload URL", async () => {
    const res = await post("/v1/ingest/attachment", golden("attachment-reserve"));
    expect(res.statusCode).toBe(201);
    expect(res.json().upload_url).toContain(`/v1/ingest/attachment/${res.json().attachment_id}`);
    const [row] = await sql`SELECT * FROM event_attachments`;
    expect(row).toMatchObject({
      event_client_id: EVENT_ID,
      original_filename: "state.json",
      content_type: "application/json",
      user_id: USER_ID,
    });
  });

  describe("questionnaire", () => {
    const answers = { q1: "text", q2: "optionId", q3: ["a", "b"], q4: 4, q5: 9 };

    const fetchSurvey = () =>
      app.inject({
        method: "GET",
        url: `/v1/questionnaires/survey?bundle_id=${BUNDLE_ID}`,
        headers: { authorization: `Bearer ${TEST_WEB_CLIENT_KEY}`, "x-owl-user-id": encodeURIComponent(USER_ID) },
      });

    beforeEach(async () => {
      const option = (id: string) => ({ id, label: id });
      const schema = {
        version: 1,
        questions: [
          { id: "q1", type: "text", title: "Text", required: true, multiline: false },
          { id: "q2", type: "single_choice", title: "One", required: true, options: [option("optionId"), option("other")] },
          { id: "q3", type: "multi_choice", title: "Many", required: true, options: [option("a"), option("b")] },
          { id: "q4", type: "rating", title: "Rate", required: true, scale: 5 },
          { id: "q5", type: "nps", title: "Recommend", required: true },
        ],
      };
      await sql`
        INSERT INTO questionnaires (project_id, slug, name, schema, is_active)
        VALUES (${testData.webProjectId}, 'survey', 'Survey', ${sql.json(schema)}, true)
      `;
    });

    it("saves a draft, resumes it and submits it", async () => {
      const draft = await post("/v1/questionnaires/survey/responses", golden("questionnaire-response"));
      expect(draft.statusCode).toBe(201);
      expect(draft.json().was_submitted).toBe(false);
      expect((await fetchSurvey()).json().in_progress).toEqual({ response_id: draft.json().id, answers });

      // The submit body differs from the draft body only in this flag.
      const complete = golden("questionnaire-response").replace('"is_complete":false', '"is_complete":true');
      const submit = await post("/v1/questionnaires/survey/responses", complete);
      expect(submit.statusCode).toBe(200);
      expect(submit.json().was_submitted).toBe(true);
      expect((await fetchSurvey()).json()).toEqual({ eligible: false, reason: "already_responded" });
    });

    it("dismiss: opts the user out of every questionnaire", async () => {
      const res = await post("/v1/questionnaires/dismiss", golden("dismiss"));
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ dismissed_at: expect.any(String) });
      expect((await fetchSurvey()).json()).toEqual({ eligible: false, reason: "globally_dismissed" });
    });
  });
});
