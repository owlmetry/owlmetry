import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import {
  buildApp,
  truncateAll,
  seedTestData,
  getToken,
  insertAppUser,
  TEST_ANDROID_BUNDLE_ID,
  TEST_ANDROID_CLIENT_KEY,
  TEST_BACKEND_CLIENT_KEY,
  TEST_BUNDLE_ID,
  TEST_CLIENT_KEY,
  TEST_DB_URL,
  TEST_IMPORT_KEY,
  TEST_SESSION_ID,
  TEST_WEB_BUNDLE_ID,
  TEST_WEB_CLIENT_KEY,
} from "./setup.js";
import { raceAgainst } from "./race-against.js";
import { registerHttpPlugins, serializeRequestForLog } from "../http-layer.js";
import { resetRateLimitBuckets } from "../middleware/rate-limit.js";
import { cleanText, clipColumn, truncateCustomAttributes } from "../utils/event-processing.js";

const NUL = "\u0000";
const LONE_HIGH = "\ud83d";
const LONE_LOW = "\ude00";
const EMOJI = LONE_HIGH + LONE_LOW;

let app: FastifyInstance;
let sql: postgres.Sql;
let testData: Awaited<ReturnType<typeof seedTestData>>;

beforeAll(async () => {
  app = await buildApp();
  sql = postgres(TEST_DB_URL, { max: 1 });
});

beforeEach(async () => {
  resetRateLimitBuckets();
  await truncateAll();
  testData = await seedTestData();
});

afterAll(async () => {
  await sql.end();
  await app.close();
});

const apple = { key: TEST_CLIENT_KEY, bundle_id: TEST_BUNDLE_ID };
const web = { key: TEST_WEB_CLIENT_KEY, bundle_id: TEST_WEB_BUNDLE_ID };

function post(url: string, key: string, payload?: object) {
  return app.inject({ method: "POST", url, headers: { authorization: `Bearer ${key}` }, payload });
}

const ingest = (events: unknown[], { key, bundle_id } = apple) => post("/v1/ingest", key, { bundle_id, events });
const importEvents = (events: unknown[]) => post("/v1/import", TEST_IMPORT_KEY, { events });

const event = (overrides: Record<string, unknown> = {}) => ({
  level: "info",
  message: "bad",
  session_id: TEST_SESSION_ID,
  ...overrides,
});
const GOOD = event({ message: "good" });

const attributes = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, "v"]));

async function onlyEvent() {
  const rows = await sql`SELECT * FROM events`;
  expect(rows).toHaveLength(1);
  return rows[0];
}

describe("cleanText and clipColumn", () => {
  it.each([
    ["keeps normal text and emoji", `a ${EMOJI} b`, `a ${EMOJI} b`],
    ["removes every U+0000", `${NUL}a${NUL}b${NUL}`, "ab"],
    ["removes a lone high surrogate", `a${LONE_HIGH}b`, "ab"],
    ["removes a lone low surrogate", `a${LONE_LOW}b`, "ab"],
    ["keeps the pair after a lone high surrogate", `${LONE_HIGH}${EMOJI}`, EMOJI],
    ["does not join halves that U+0000 separates", `${LONE_HIGH}${NUL}${LONE_LOW}`, ""],
  ])("%s", (_, input, expected) => {
    expect(cleanText(input)).toBe(expected);
  });

  it("maps absent values and values without text to null", () => {
    for (const value of [undefined, null, "", NUL]) expect(clipColumn(value, 10)).toBeNull();
  });

  it("cuts after cleaning and never inside a surrogate pair", () => {
    expect(clipColumn(`${NUL}abcdef`, 5)).toBe("abcde");
    expect(clipColumn(`abcd${EMOJI}`, 5)).toBe("abcd");
    expect(clipColumn(`abc${EMOJI}`, 5)).toBe(`abc${EMOJI}`);
    expect(clipColumn(42, 5)).toBe("42");
  });

  it("caps an attribute whose key is also an Object.prototype member", () => {
    const value = "x".repeat(300);
    expect(truncateCustomAttributes({ constructor: value } as never)).toEqual({ constructor: value.slice(0, 200) });
  });
});

describe("events that are rejected without the rest of their batch", () => {
  const cases: [description: string, bad: unknown, message: string][] = [
    ["a null entry", null, "must be an object"],
    ["a string entry", "text", "must be an object"],
    ["an array entry", [], "must be an object"],
    ["a message of U+0000 only", event({ message: NUL }), "message is required and must be a string"],
    ["a session_id that is not a UUID", event({ session_id: "session-1" }), "session_id must be a UUID"],
    ["a client_event_id that is not a UUID", event({ client_event_id: "event-1" }), "client_event_id must be a UUID"],
    ["a numeric client_event_id", event({ client_event_id: 1 }), "client_event_id must be a UUID"],
    ["a user_id of 256 characters", event({ user_id: "u".repeat(256) }), "user_id must be a string of at most 255 characters"],
    ["an object as user_id", event({ user_id: { id: 1 } }), "user_id must be a string of at most 255 characters"],
    ["a string as custom_attributes", event({ custom_attributes: "a=b" }), "custom_attributes must be an object"],
    ["an array as custom_attributes", event({ custom_attributes: ["a"] }), "custom_attributes must be an object"],
  ];

  it.each(cases)("ingest: %s", async (_, bad, message) => {
    const res = await ingest([bad, GOOD]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accepted: 1, rejected: 1, errors: [{ index: 0, message: `events[0]: ${message}` }] });
    expect((await onlyEvent()).message).toBe("good");
  });

  it.each(cases)("import: %s", async (_, bad, message) => {
    const res = await importEvents([bad, GOOD]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      accepted: 1,
      updated: 0,
      rejected: 1,
      errors: [{ index: 0, message: `events[0]: ${message}` }],
    });
    expect((await onlyEvent()).message).toBe("good");
  });
});

describe("absent values and value types", () => {
  it.each([
    ["ingest", ingest],
    ["import", importEvents],
  ])("%s accepts null and empty client_event_id, user_id and custom_attributes", async (_, send) => {
    const absent = (value: unknown) => event({ client_event_id: value, user_id: value, custom_attributes: value });
    const res = await send([absent(null), absent("")]);
    expect(res.json()).toMatchObject({ accepted: 2, rejected: 0 });
    for (const row of await sql`SELECT * FROM events`) {
      expect(row).toMatchObject({ client_event_id: null, user_id: null, custom_attributes: null });
    }
  });

  it.each([
    ["ingest", ingest],
    ["import", importEvents],
  ])("%s stores a numeric user_id as text", async (_, send) => {
    const res = await send([event({ user_id: 12345 })]);
    expect(res.json()).toMatchObject({ accepted: 1, rejected: 0 });
    expect((await onlyEvent()).user_id).toBe("12345");
    expect(await sql`SELECT user_id FROM app_users`).toEqual([{ user_id: "12345" }]);
  });

  it("does not fail the batch for an is_dev that is not a boolean", async () => {
    const res = await ingest([
      event({ message: "1", is_dev: "yes" }),
      event({ message: "2", is_dev: "true" }),
      event({ message: "3", is_dev: true }),
      event({ message: "4", is_dev: null }),
    ]);
    expect(res.json()).toEqual({ accepted: 4, rejected: 0 });
    const rows = await sql`SELECT is_dev FROM events ORDER BY message`;
    expect(rows.map((row) => row.is_dev)).toEqual([false, true, true, false]);
  });
});

describe("clipping and cleaning", () => {
  it("clips every over-long context column and stores the event", async () => {
    const long = "x".repeat(300);
    const limits = {
      screen_name: 255,
      os_version: 50,
      app_version: 50,
      sdk_name: 50,
      sdk_version: 50,
      device_model: 100,
      build_number: 50,
      locale: 20,
      preferred_language: 35,
    };
    const columns = Object.keys(limits);
    const res = await ingest([event({ user_id: "u".repeat(255), ...Object.fromEntries(columns.map((c) => [c, long])) })]);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });

    const row = await onlyEvent();
    expect(Object.fromEntries(columns.map((c) => [c, row[c].length]))).toEqual(limits);
    expect(row.user_id).toHaveLength(255);
    // The denormalised user row takes the same clipped values.
    expect(await sql`SELECT 1 FROM app_users`).toHaveLength(1);
  });

  it("removes U+0000 from every text field", async () => {
    const res = await ingest([
      event({
        message: `mes${NUL}sage`,
        source_module: `mod${NUL}ule`,
        screen_name: `scr${NUL}een`,
        user_id: `us${NUL}er`,
        custom_attributes: { [`k${NUL}ey`]: `val${NUL}ue` },
      }),
      GOOD,
    ]);
    expect(res.json()).toEqual({ accepted: 2, rejected: 0 });
    const [row] = await sql`SELECT * FROM events WHERE message <> 'good'`;
    expect(row).toMatchObject({
      message: "message",
      source_module: "module",
      screen_name: "screen",
      user_id: "user",
      custom_attributes: { key: "value" },
    });
  });

  it("stores an attribute value that is cut inside a surrogate pair", async () => {
    const res = await ingest([event({ custom_attributes: { text: "x".repeat(199) + EMOJI } })]);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
    expect((await onlyEvent()).custom_attributes).toEqual({ text: "x".repeat(199) });
  });

  it("removes lone surrogates from the message and the attributes", async () => {
    const res = await ingest([
      event({ message: `a${LONE_HIGH}b ${EMOJI}`, custom_attributes: { [`k${LONE_LOW}`]: `v${LONE_HIGH}` } }),
    ]);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
    expect(await onlyEvent()).toMatchObject({ message: `ab ${EMOJI}`, custom_attributes: { k: "v" } });
  });

  it("maps a claimed anonymous id that carries a U+0000 to its user", async () => {
    const anonymousId = `owl_anon_${randomUUID()}`;
    await insertAppUser(testData.projectId, "real-user", { claimedFrom: [anonymousId] });
    const res = await ingest([event({ user_id: anonymousId + NUL })]);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
    expect((await onlyEvent()).user_id).toBe("real-user");
  });
});

describe("metric and funnel rows of a batch", () => {
  const timestamp = new Date().toISOString();
  const metric = (slug: string, duration_ms = "120") =>
    event({ message: `metric:${slug}:complete`, custom_attributes: { duration_ms }, timestamp });
  const step = (name: string) => event({ message: `step:${name}`, timestamp });

  const slugs = async () => (await sql`SELECT metric_slug FROM metric_events ORDER BY 1`).map((row) => row.metric_slug);
  const steps = async () => (await sql`SELECT step_name FROM funnel_events ORDER BY 1`).map((row) => row.step_name);

  it.each([
    ["ingest", ingest],
    ["import", importEvents],
  ])("%s: a value that does not fit loses only its own row", async (_, send) => {
    const batch = [
      metric("a".repeat(256)),
      metric("too-slow", "2147483648"),
      metric("too-fast", "-2147483649"),
      metric("checkout"),
      step("s".repeat(256)),
      step("cart"),
    ];
    expect((await send(batch)).json()).toMatchObject({ accepted: batch.length, rejected: 0 });
    expect(await sql`SELECT 1 FROM events`).toHaveLength(batch.length);
    expect(await slugs()).toEqual(["checkout"]);
    expect(await steps()).toEqual(["cart"]);
  });

  it("keeps every value that fits its column", async () => {
    const slug = "a".repeat(255);
    // Postgres counts code points, and drops spaces past the limit.
    const emojis = EMOJI.repeat(255);
    const padded = "s".repeat(255);
    const res = await ingest([metric(slug, "2147483647"), metric("b", "soon"), step(emojis), step(`${padded}  `)]);
    expect(res.json()).toEqual({ accepted: 4, rejected: 0 });
    expect(await sql`SELECT metric_slug, duration_ms FROM metric_events ORDER BY 1`).toEqual([
      { metric_slug: slug, duration_ms: 2147483647 },
      { metric_slug: "b", duration_ms: null },
    ]);
    expect((await steps()).sort()).toEqual([padded, emojis].sort());
  });
});

describe("request body of POST /v1/ingest", () => {
  const NO_EVENTS = { error: "events array is required" };

  it("answers 400 when the body is missing", async () => {
    const res = await post("/v1/ingest", TEST_CLIENT_KEY);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(NO_EVENTS);
  });

  it.each([
    ["a text/plain body", "text/plain", JSON.stringify({ bundle_id: TEST_BUNDLE_ID, events: [GOOD] })],
    ["a JSON null", "application/json", "null"],
    ["a JSON array", "application/json", "[1]"],
  ])("answers 400 for %s", async (_, contentType, payload) => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/ingest",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}`, "content-type": contentType },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(NO_EVENTS);
  });
});

describe("client_event_id in upper case (Swift)", () => {
  const upper = "ABCDEF01-2345-4678-9ABC-DEF012345678";

  it("ingest does not store a retry twice", async () => {
    const batch = [event({ client_event_id: upper })];
    expect((await ingest(batch)).json()).toEqual({ accepted: 1, rejected: 0 });
    expect((await ingest(batch)).json()).toEqual({ accepted: 0, rejected: 0 });
    expect((await onlyEvent()).client_event_id).toBe(upper.toLowerCase());
  });

  it("import updates the stored event", async () => {
    const timestamp = new Date().toISOString();
    await importEvents([event({ client_event_id: upper, timestamp })]);
    const res = await importEvents([event({ client_event_id: upper, timestamp, message: "changed" })]);
    expect(res.json()).toEqual({ accepted: 0, updated: 1, rejected: 0 });
    expect((await onlyEvent()).message).toBe("changed");
  });
});

describe("requests with the same events that overlap", () => {
  const ROUNDS = 10;
  const batchOf = (count: number, session_id: string = randomUUID()) =>
    Array.from({ length: count }, (_, i) => ({
      ...event({ message: `metric:m${i}:complete` }),
      session_id,
      client_event_id: randomUUID(),
    }));

  const stored = async (table: "events" | "metric_events") =>
    (await sql`SELECT client_event_id FROM ${sql(table)} ORDER BY 1`).map((row) => row.client_event_id);

  /** Sends every batch at the same time and returns the accepted counts. */
  async function sendTogether(batches: unknown[][]) {
    resetRateLimitBuckets();
    const responses = await Promise.all(batches.map((batch) => ingest(batch, web)));
    for (const res of responses) {
      expect(res.statusCode).toBe(200);
      expect(res.json().rejected).toBe(0);
    }
    return responses.map((res) => res.json().accepted as number);
  }

  // The lock of lockEventSessions in routes/ingest.ts.
  const lockSession = (tx: postgres.Sql, appId: string, sessionId: string) =>
    tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${appId}:${sessionId}`}, 0))`;

  it("stores each event of a web key once", async () => {
    const sent: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const batch = batchOf(31);
      sent.push(...batch.map((e) => e.client_event_id));
      expect((await sendTogether([batch, batch])).sort()).toEqual([0, batch.length]);
    }
    expect(await stored("events")).toEqual(sent.sort());
    expect(await stored("metric_events")).toEqual(sent);
  });

  it("accepts only the new events of a batch that overlaps in part", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const session = randomUUID();
      const [first, both, second] = [batchOf(3, session), batchOf(3, session), batchOf(3, session)];
      const accepted = await sendTogether([[...first, ...both], [...both, ...second]]);
      expect(accepted.sort()).toEqual([3, 6]);
    }
    expect(await stored("events")).toHaveLength(ROUNDS * 9);
  });

  it("stores each event once when the batches share several sessions in a different order", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const batch = Array.from({ length: 5 }, () => batchOf(2)).flat();
      expect((await sendTogether([batch, [...batch].reverse()])).sort()).toEqual([0, batch.length]);
    }
    expect(await stored("events")).toHaveLength(ROUNDS * 10);
  });

  it("waits for a web request of the same session and then sees its events", async () => {
    const [held] = batchOf(1);
    const res = await raceAgainst(
      async (tx) => {
        await lockSession(tx, testData.webAppId, held.session_id);
        await tx`
          INSERT INTO events (app_id, client_event_id, session_id, level, message, timestamp)
          VALUES (${testData.webAppId}, ${held.client_event_id}, ${held.session_id}, 'info', 'first', NOW())
        `;
      },
      () => ingest([held], web),
    );
    expect(res.json()).toEqual({ accepted: 0, rejected: 0 });
    expect((await onlyEvent()).message).toBe("first");
  });

  it("does not wait for a web request of another session", async () => {
    await sql.begin(async (tx) => {
      await lockSession(tx as unknown as postgres.Sql, testData.webAppId, randomUUID());
      expect(await sendTogether([batchOf(2), batchOf(3)])).toEqual([2, 3]);
    });
    expect(await stored("events")).toHaveLength(5);
  });

  // The lock is taken only inside this transaction.
  it.each([
    ["apple", apple, 0],
    ["android", { key: TEST_ANDROID_CLIENT_KEY, bundle_id: TEST_ANDROID_BUNDLE_ID }, 0],
    ["backend", { key: TEST_BACKEND_CLIENT_KEY, bundle_id: "" }, 0],
    ["web", web, 1],
  ])("opens a transaction for a web key only: %s", async (_, target, transactions) => {
    const transaction = vi.spyOn(app.db, "transaction");
    try {
      const batch = batchOf(2);
      expect((await ingest(batch, target)).json()).toEqual({ accepted: 2, rejected: 0 });
      expect((await ingest(batch, target)).json()).toEqual({ accepted: 0, rejected: 0 });
      expect(transaction).toHaveBeenCalledTimes(transactions * 2);
    } finally {
      transaction.mockRestore();
    }
  });
});

describe("limits for web client keys only", () => {
  const SOURCE_MODULE_ERROR = "source_module must be a string of at most 255 characters";

  it.each([
    ["a message of 2001 characters", { message: "m".repeat(2001) }, "message exceeds 2000 characters"],
    ["a source_module of 256 characters", { source_module: "s".repeat(256) }, SOURCE_MODULE_ERROR],
    ["a source_module in an array", { source_module: ["s".repeat(1000)] }, SOURCE_MODULE_ERROR],
    ["65 attribute keys", { custom_attributes: attributes(65) }, "too many custom_attributes keys (max 64)"],
    ["an attribute key of 65 characters", { custom_attributes: { ["k".repeat(65)]: "v" } }, "custom_attributes key exceeds 64 characters"],
  ])("rejects %s from a web key and accepts it from an apple key", async (_, overrides, message) => {
    const batch = [event(overrides), GOOD];
    expect((await ingest(batch, web)).json()).toEqual({
      accepted: 1,
      rejected: 1,
      errors: [{ index: 0, message: `events[0]: ${message}` }],
    });
    expect((await ingest(batch, apple)).json()).toEqual({ accepted: 2, rejected: 0 });
  });

  it("accepts a web event at every limit", async () => {
    const custom_attributes = { ...attributes(63), ["k".repeat(64)]: "v" };
    const source_module = "s".repeat(255);
    // The limit applies to the stored value, so the U+0000 does not count.
    const sent = event({ message: "m".repeat(2000), source_module: source_module + NUL, custom_attributes });
    const res = await ingest([sent], web);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
    expect(await onlyEvent()).toMatchObject({ source_module, custom_attributes });
  });

  it("stores a long source_module from an apple key unchanged", async () => {
    const source_module = `${"Folder/".repeat(100)}CartView.swift:checkout():42`;
    expect((await ingest([event({ source_module })], apple)).json()).toEqual({ accepted: 1, rejected: 0 });
    expect((await onlyEvent()).source_module).toBe(source_module);
  });

  it("accepts environment web and rejects ios for a web app", async () => {
    const res = await ingest([event({ environment: "web" }), event({ environment: "ios" })], web);
    expect(res.json()).toMatchObject({ accepted: 1, rejected: 1, errors: [{ index: 1 }] });
    expect((await onlyEvent()).environment).toBe("web");
  });
});

describe("events as the other SDKs send them", () => {
  const timestamp = new Date().toISOString();

  /** owlmetry-swift Models/LogEvent.swift: upper-case UUIDs, also inside the anonymous id. */
  const swift = {
    client_event_id: "11111111-2222-4333-8444-ABCDEFABCDEF",
    session_id: "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
    user_id: "owl_anon_99999999-8888-4777-8666-ABCDEFABCDEF",
    level: "warn",
    source_module: "CartView.swift:checkout():42",
    message: `Checkout failed ${EMOJI}`,
    screen_name: "Cart",
    custom_attributes: { color: "blue", _file: "CartView.swift", _function: "checkout()", _line: "42", _connection: "wifi" },
    environment: "ios",
    os_version: "18.1",
    app_version: "1.2.3",
    sdk_name: "owlmetry-swift",
    sdk_version: "0.9.0",
    build_number: "108",
    device_model: "iPhone17,1",
    locale: "en_US",
    preferred_language: "en-US",
    supported_languages: ["de", "en"],
    is_dev: true,
    timestamp,
  };

  /** owlmetry-android LogEvent.kt: the Swift keys with lower-case UUIDs. */
  const android = {
    ...swift,
    client_event_id: swift.client_event_id.toLowerCase(),
    session_id: swift.session_id.toLowerCase(),
    user_id: swift.user_id.toLowerCase(),
    source_module: "Main.kt:onCreate:42",
    environment: "android",
    os_version: "14",
    sdk_name: "owlmetry-android",
    device_model: "Google Pixel 8",
  };

  /** owlmetry-node createEvent(): no device fields. */
  const node = {
    client_event_id: "11111111-2222-4333-8444-555555555555",
    session_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    user_id: "user_12345",
    level: "error",
    source_module: "/app/server.js:12",
    message: "Payment failed",
    custom_attributes: { _error_type: "TypeError", _error_stack: "TypeError: x\n" + "at f (server.js:1:1)\n".repeat(100) },
    environment: "backend",
    app_version: "1.2.3",
    sdk_name: "owlmetry-node",
    sdk_version: "0.5.0",
    is_dev: false,
    timestamp,
  };

  it.each([
    ["Swift", swift, apple],
    ["Android", android, { key: TEST_ANDROID_CLIENT_KEY, bundle_id: TEST_ANDROID_BUNDLE_ID }],
    ["Node", node, { key: TEST_BACKEND_CLIENT_KEY, bundle_id: undefined as unknown as string }],
  ])("%s: every field is stored unchanged", async (_, sent, caller) => {
    const res = await ingest([sent], caller);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0 });
    // supported_languages is stored on the app, not on the event.
    const { supported_languages: _languages, ...columns } = sent as typeof swift;
    expect(await onlyEvent()).toMatchObject({
      ...columns,
      client_event_id: sent.client_event_id.toLowerCase(),
      session_id: sent.session_id.toLowerCase(),
      timestamp: new Date(timestamp),
    });
  });
});

describe("POST /v1/ingest/attachment", () => {
  const reserve = (overrides: object) =>
    post("/v1/ingest/attachment", TEST_CLIENT_KEY, {
      client_event_id: randomUUID(),
      original_filename: "input.bin",
      content_type: "application/octet-stream",
      size_bytes: 64,
      sha256: "a".repeat(64),
      ...overrides,
    });

  it("answers 400 for a client_event_id that is not a UUID", async () => {
    const res = await reserve({ client_event_id: "event-1" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "invalid_request", message: "client_event_id must be a UUID" });
    expect((await reserve({ client_event_id: randomUUID().toUpperCase() })).statusCode).toBe(201);
  });

  it("answers 400 for a content_type of more than 128 characters", async () => {
    const contentType = (length: number) => "application/x-".padEnd(length, "a");
    const res = await reserve({ content_type: contentType(129) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: "invalid_request", message: "content_type must be at most 128 chars" });
    expect((await reserve({ content_type: contentType(128) })).statusCode).toBe(201);
  });
});

describe("POST /v1/apps", () => {
  const create = async (bundle_id: string) =>
    post("/v1/apps", await getToken(app), { name: "Shop", platform: "web", project_id: testData.webProjectId, bundle_id });

  it("trims bundle_id and changes nothing else in it", async () => {
    const res = await create(" https://Shop.example/ \n");
    expect(res.statusCode).toBe(201);
    expect(res.json().bundle_id).toBe("https://Shop.example/");
  });

  it("treats a blank bundle_id as missing", async () => {
    const res = await create(" \n");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bundle_id is required for non-backend platforms" });
  });
});

describe("questionnaires", () => {
  const url = "/v1/questionnaires/survey";
  const userId = "jörg+test@example.com";
  let questionnaireId: string;

  beforeEach(async () => {
    const question = (id: string, required: boolean) => ({ id, type: "text", title: id, required, multiline: false });
    const schema = { version: 1, questions: [question("q_required", true), question("q_optional", false)] };
    const [row] = await sql`
      INSERT INTO questionnaires (project_id, slug, name, schema, is_active)
      VALUES (${testData.webProjectId}, 'survey', 'Survey', ${sql.json(schema)}, true)
      RETURNING id
    `;
    questionnaireId = row.id;
  });

  const save = (answers: Record<string, string | null>, is_complete = false, user_id = userId) =>
    post(`${url}/responses`, web.key, { bundle_id: web.bundle_id, user_id, answers, is_complete });

  const fetchSurvey = (headers: Record<string, string>, query = "") =>
    app.inject({
      method: "GET",
      url: `${url}?bundle_id=${web.bundle_id}${query}`,
      headers: { authorization: `Bearer ${web.key}`, ...headers },
    });

  const storedAnswers = async () => (await sql`SELECT answers FROM questionnaire_responses`).map((row) => row.answers);

  describe("user id of the fetch", () => {
    const draft = { q_required: "draft" };

    beforeEach(async () => {
      expect((await save(draft)).statusCode).toBe(201);
    });

    it("comes from the X-Owl-User-Id header", async () => {
      const res = await fetchSurvey({ "x-owl-user-id": encodeURIComponent(userId) });
      expect(res.json().in_progress.answers).toEqual(draft);
    });

    it("comes from the query without the header", async () => {
      const res = await fetchSurvey({}, `&user_id=${encodeURIComponent(userId)}`);
      expect(res.json().in_progress.answers).toEqual(draft);
    });

    it("prefers the header over the query", async () => {
      const res = await fetchSurvey({ "x-owl-user-id": "someone-else" }, `&user_id=${encodeURIComponent(userId)}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty("in_progress");
    });

    it("ignores an encoded U+0000", async () => {
      const res = await fetchSurvey({ "x-owl-user-id": `${encodeURIComponent(userId)}%00` });
      expect(res.json().in_progress.answers).toEqual(draft);
    });

    it("can be longer than 255 characters while it is encoded", async () => {
      const longId = "あ".repeat(255);
      const answers = { q_required: "long id" };
      expect((await save(answers, false, longId)).statusCode).toBe(201);
      const res = await fetchSurvey({ "x-owl-user-id": encodeURIComponent(longId) });
      expect(res.statusCode).toBe(200);
      expect(res.json().in_progress.answers).toEqual(answers);
    });

    it.each([
      ["a bad encoding", "%E0%A4%A"],
      ["more than 255 characters", "u".repeat(256)],
      ["more than 255 characters after decoding", encodeURIComponent("あ".repeat(256))],
    ])("answers 400 for %s", async (_, header) => {
      const res = await fetchSurvey({ "x-owl-user-id": header });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "invalid user id" });
    });
  });

  describe("null as an answer", () => {
    it("removes the stored draft value, and an omitted answer keeps it", async () => {
      await save({ q_required: "one", q_optional: "two" });
      expect((await save({ q_optional: null })).statusCode).toBe(200);
      expect(await storedAnswers()).toEqual([{ q_required: "one" }]);
    });

    it("is removed before the required questions are checked", async () => {
      await save({ q_required: "one", q_optional: "two" });
      const incomplete = await save({ q_required: null }, true);
      expect(incomplete.statusCode).toBe(400);
      expect(incomplete.json()).toEqual({ error: '"q_required" is required' });

      expect((await save({ q_optional: null }, true)).json().was_submitted).toBe(true);
      expect(await storedAnswers()).toEqual([{ q_required: "one" }]);
    });

    it("also removes the value that a concurrent first save stored", async () => {
      const res = await raceAgainst(
        (tx) => tx`
          INSERT INTO questionnaire_responses (questionnaire_id, slug, app_id, project_id, user_id, answers, status)
          VALUES (${questionnaireId}, 'survey', ${testData.webAppId}, ${testData.webProjectId}, ${userId},
                  ${tx.json({ q_required: "one", q_optional: "two" })}, 'draft')
        `,
        () => save({ q_required: "new", q_optional: null }),
      );
      expect(res.statusCode).toBeLessThan(300);
      expect(await storedAnswers()).toEqual([{ q_required: "new" }]);
    });
  });
});

describe("request log", () => {
  it("hides the user_id value of the url and keeps Fastify's default fields", async () => {
    const lines: string[] = [];
    const logged = Fastify({
      logger: { serializers: { req: serializeRequestForLog }, stream: { write: (line: string) => void lines.push(line) } },
    });
    logged.get("/v1/questionnaires/:slug", async () => ({}));
    await logged.inject("/v1/questionnaires/a?user_id=jane%40example.com&bundle_id=app.example.com&other_user_id=1");
    await logged.inject("/v1/questionnaires/a?bundle_id=app.example.com&user_id=jane%40example.com");
    await logged.close();

    expect(lines.join("")).not.toContain("jane");
    const requests = lines.map((line) => JSON.parse(line).req).filter(Boolean);
    expect(requests.map((req) => req.url)).toEqual([
      "/v1/questionnaires/a?user_id=[redacted]&bundle_id=app.example.com&other_user_id=1",
      "/v1/questionnaires/a?bundle_id=app.example.com&user_id=[redacted]",
    ]);
    expect(requests[0]).toMatchObject({ method: "GET", host: expect.any(String), remoteAddress: "127.0.0.1" });
  });

  it("hides the user_id value of a url without a route and answers as Fastify does by default", async () => {
    const lines: string[] = [];
    const logged = Fastify({
      logger: { serializers: { req: serializeRequestForLog }, stream: { write: (line: string) => void lines.push(line) } },
    });
    await registerHttpPlugins(logged, { jwtSecret: "test-secret", corsOrigins: [], browserSdkCors: true });
    const plain = Fastify({ logger: false });

    const url = "/v1/questionnaires/a/?user_id=jane%40example.com&bundle_id=app.example.com";
    for (const method of ["GET", "POST"] as const) {
      const res = await logged.inject({ method, url });
      const expected = await plain.inject({ method, url });
      expect(res.statusCode).toBe(404);
      expect(res.body).toBe(expected.body);
      expect(res.headers["content-type"]).toBe(expected.headers["content-type"]);
    }
    await logged.close();
    await plain.close();

    expect(lines.join("")).not.toContain("jane");
    expect(lines.map((line) => JSON.parse(line).msg)).toContain(
      "Route GET:/v1/questionnaires/a/?user_id=[redacted]&bundle_id=app.example.com not found",
    );
  });
});
