import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import {
  buildApp,
  truncateAll,
  seedTestData,
  TEST_CLIENT_KEY,
  TEST_WEB_CLIENT_KEY,
  TEST_BUNDLE_ID,
  TEST_WEB_BUNDLE_ID,
  TEST_DB_URL,
} from "./setup.js";
import {
  WEB_INGEST_NOTIFICATION_LIMIT_PER_HOUR as LIMIT,
  allowIngestNotification,
  resetIngestNotificationThrottle,
} from "../utils/notification-throttle.js";

const HOUR_MS = 60 * 60 * 1000;

beforeEach(() => {
  resetIngestNotificationThrottle();
});

describe("allowIngestNotification", () => {
  it("counts each app and each type on its own", () => {
    for (let i = 0; i < LIMIT; i++) expect(allowIngestNotification("app-1", "feedback.new", 0)).toBe(true);
    expect(allowIngestNotification("app-1", "feedback.new", 0)).toBe(false);
    expect(allowIngestNotification("app-1", "questionnaire.response_new", 0)).toBe(true);
    expect(allowIngestNotification("app-2", "feedback.new", 0)).toBe(true);
  });

  it("the window slides after one hour", () => {
    allowIngestNotification("app-1", "feedback.new", 0);
    for (let i = 1; i < LIMIT; i++) allowIngestNotification("app-1", "feedback.new", 1000);

    expect(allowIngestNotification("app-1", "feedback.new", HOUR_MS - 1)).toBe(false);
    // Only the first notification has left the window, so there is room for exactly one.
    expect(allowIngestNotification("app-1", "feedback.new", HOUR_MS)).toBe(true);
    expect(allowIngestNotification("app-1", "feedback.new", HOUR_MS)).toBe(false);
    expect(allowIngestNotification("app-1", "feedback.new", HOUR_MS + 1000)).toBe(true);
  });
});

describe("ingest routes", () => {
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

  async function sendFeedback(key: string, bundle_id: string, count: number, extra: object = {}) {
    for (let i = 0; i < count; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/v1/feedback",
        headers: { authorization: `Bearer ${key}` },
        payload: { bundle_id, message: `Message ${i}`, ...extra },
      });
      expect(res.statusCode).toBe(201);
    }
  }

  async function countRows(table: "feedback" | "questionnaire_responses") {
    const [row] = await sql`SELECT count(*)::int AS count FROM ${sql(table)}`;
    return row.count as number;
  }

  /** Waits until the fire-and-forget dispatches have settled at `expected`. */
  async function expectNotifications(type: string, expected: number) {
    const count = async () => {
      const [row] = await sql`SELECT count(*)::int AS count FROM notifications WHERE type = ${type}`;
      return row.count as number;
    };
    await vi.waitFor(async () => expect(await count()).toBeGreaterThanOrEqual(expected), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await count()).toBe(expected);
  }

  it("the 21st web feedback in an hour stores the row and sends no notification", async () => {
    await sendFeedback(TEST_WEB_CLIENT_KEY, TEST_WEB_BUNDLE_ID, LIMIT + 1);
    expect(await countRows("feedback")).toBe(LIMIT + 1);
    await expectNotifications("feedback.new", LIMIT);
  });

  it("dev feedback does not use up the limit", async () => {
    await sendFeedback(TEST_WEB_CLIENT_KEY, TEST_WEB_BUNDLE_ID, LIMIT, { is_dev: true });
    await sendFeedback(TEST_WEB_CLIENT_KEY, TEST_WEB_BUNDLE_ID, 1);
    await expectNotifications("feedback.new", 1);
  });

  it("apple feedback is never throttled", async () => {
    await sendFeedback(TEST_CLIENT_KEY, TEST_BUNDLE_ID, LIMIT + 1);
    await expectNotifications("feedback.new", LIMIT + 1);
  });

  it("questionnaire submits follow the rule, with their own count", async () => {
    const schema = { version: 1, questions: [{ id: "q1", type: "text", title: "Why?", required: false }] };
    for (const projectId of [testData.webProjectId, testData.projectId]) {
      await sql`
        INSERT INTO questionnaires (project_id, slug, name, schema, is_active)
        VALUES (${projectId}, 'survey', 'Survey', ${sql.json(schema)}, true)
      `;
    }
    const save = async (key: string, bundle_id: string, is_complete: boolean) => {
      const res = await app.inject({
        method: "POST",
        url: "/v1/questionnaires/survey/responses",
        headers: { authorization: `Bearer ${key}` },
        payload: { bundle_id, user_id: randomUUID(), answers: {}, is_complete },
      });
      expect(res.statusCode).toBe(201);
    };

    await sendFeedback(TEST_WEB_CLIENT_KEY, TEST_WEB_BUNDLE_ID, 1);
    // A draft sends no notification, so it does not count either.
    await save(TEST_WEB_CLIENT_KEY, TEST_WEB_BUNDLE_ID, false);
    for (let i = 0; i < LIMIT + 1; i++) await save(TEST_WEB_CLIENT_KEY, TEST_WEB_BUNDLE_ID, true);
    expect(await countRows("questionnaire_responses")).toBe(LIMIT + 2);
    await expectNotifications("questionnaire.response_new", LIMIT);
    await expectNotifications("feedback.new", 1);

    for (let i = 0; i < LIMIT + 1; i++) await save(TEST_CLIENT_KEY, TEST_BUNDLE_ID, true);
    await expectNotifications("questionnaire.response_new", LIMIT * 2 + 1);
  });
});
