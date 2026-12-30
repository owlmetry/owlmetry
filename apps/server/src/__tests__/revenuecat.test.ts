import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import {
  buildApp,
  truncateAll,
  seedTestData,
  TEST_CLIENT_KEY,
  TEST_BUNDLE_ID,
  TEST_SESSION_ID,
  TEST_DB_URL,
  getTokenAndTeamId,
  makeJobContext,
} from "./setup.js";
import { revenuecatSyncHandler } from "../jobs/revenuecat-sync.js";
import {
  clearRevenueCatLookupMapsCache,
  clearRevenueCatProjectIdCache,
} from "../utils/revenuecat-user-sync.js";

let app: FastifyInstance;
let projectId: string;
let appId: string;
let token: string;
let teamId: string;

const WEBHOOK_SECRET = "whsec_test_secret_12345";
const RC_API_KEY = "sk_test_revenuecat_key";

beforeAll(async () => {
  app = await buildApp();
});

beforeEach(async () => {
  await truncateAll();
  clearRevenueCatLookupMapsCache();
  clearRevenueCatProjectIdCache();
  const seed = await seedTestData();
  projectId = seed.projectId;
  appId = seed.appId;
  const auth = await getTokenAndTeamId(app);
  token = auth.token;
  teamId = auth.teamId;
});

afterAll(async () => {
  await app.close();
});

// --- Helper: insert RC integration directly into DB ---
async function createRevenueCatIntegration(opts?: { enabled?: boolean; webhookSecret?: string; apiKey?: string }) {
  const client = postgres(TEST_DB_URL, { max: 1 });
  const config = {
    api_key: opts?.apiKey ?? RC_API_KEY,
    webhook_secret: opts?.webhookSecret ?? WEBHOOK_SECRET,
  };
  const [row] = await client`
    INSERT INTO project_integrations (project_id, provider, config, enabled)
    VALUES (${projectId}, 'revenuecat', ${JSON.stringify(config)}::jsonb, ${opts?.enabled ?? true})
    RETURNING id
  `;
  await client.end();
  return row.id;
}

// --- Helper: ingest events to create app_users rows ---
async function ingestEvent(userId: string) {
  await app.inject({
    method: "POST",
    url: "/v1/ingest",
    headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
    payload: {
      bundle_id: TEST_BUNDLE_ID,
      events: [{
        message: "test event",
        level: "info",
        session_id: TEST_SESSION_ID,
        user_id: userId,
        timestamp: new Date().toISOString(),
      }],
    },
  });
  // Wait for fire-and-forget app_users upsert
  await new Promise((r) => setTimeout(r, 100));
}

// --- Helper: read user properties from DB ---
async function getUserProperties(userId: string): Promise<Record<string, string> | null> {
  const client = postgres(TEST_DB_URL, { max: 1 });
  const [row] = await client`
    SELECT properties FROM app_users WHERE project_id = ${projectId} AND user_id = ${userId}
  `;
  await client.end();
  return (row?.properties as Record<string, string>) ?? null;
}

// --- Helper: check whether an app_users row exists at all (getUserProperties
// can't distinguish "no row" from "row with null properties") ---
async function appUserRowExists(userId: string): Promise<boolean> {
  const client = postgres(TEST_DB_URL, { max: 1 });
  const rows = await client`
    SELECT 1 FROM app_users WHERE project_id = ${projectId} AND user_id = ${userId}
  `;
  await client.end();
  return rows.length > 0;
}

// --- Exact RevenueCat webhook payload builders ---

function buildWebhookPayload(eventType: string, overrides: Record<string, unknown> = {}) {
  return {
    api_version: "1.0",
    event: {
      type: eventType,
      id: randomUUID(),
      event_timestamp_ms: Date.now(),
      app_user_id: "rc_user_123",
      original_app_user_id: "rc_user_123",
      aliases: ["rc_user_123"],
      product_id: "premium_monthly",
      entitlement_ids: ["pro"],
      period_type: "NORMAL",
      purchased_at_ms: Date.now() - 86400000,
      expiration_at_ms: Date.now() + 86400000 * 30,
      store: "APP_STORE",
      environment: "PRODUCTION",
      currency: "USD",
      price: 9.99,
      price_in_purchased_currency: 9.99,
      country_code: "US",
      subscriber_attributes: {},
      transaction_id: "txn_" + randomUUID().slice(0, 8),
      original_transaction_id: "orig_txn_" + randomUUID().slice(0, 8),
      ...overrides,
    },
  };
}

// --- V2 API mocks ---

const TEST_RC_PROJECT_ID = "proj_test_abc123";

function buildProjectsResponse(projectId: string = TEST_RC_PROJECT_ID) {
  return {
    object: "list" as const,
    items: [
      { object: "project" as const, id: projectId, name: "Test", created_at: Date.now() },
    ],
    next_page: null,
    url: "/v2/projects",
  };
}

// Builds a /v2/projects/{id}/customers/{id}/active_entitlements response.
// IMPORTANT: the real RC API returns ONLY `entitlement_id` + `expires_at` per
// item — `lookup_key` / `display_name` / `product_identifier` are NOT present
// (verified live 2026-05-19). `lookup_key` here is a test-setup convenience
// only, used to derive `entitlement_id` (`ent_${lookup_key}`) so a sibling
// `buildProjectEntitlementsResponse([{ lookup_key }])` produces matching IDs
// for the cross-reference map. Not emitted in the response.
function buildActiveEntitlementsResponse(
  items: Array<{ lookup_key: string; expires_at?: number | null }> = [
    { lookup_key: "pro", expires_at: Date.now() + 86400000 * 30 },
  ],
) {
  return {
    object: "list" as const,
    items: items.map((i) => ({
      object: "customer.active_entitlement" as const,
      entitlement_id: `ent_${i.lookup_key}`,
      expires_at: i.expires_at ?? null,
    })),
    next_page: null,
    url: "/v2/projects/.../active_entitlements",
  };
}

// Builds a /v2/projects/{id}/entitlements response (project-scoped definitions).
// This is the endpoint that exposes lookup_keys; the per-customer endpoint above
// is opaque-ID-only.
function buildProjectEntitlementsResponse(
  items: Array<{ lookup_key: string; display_name?: string | null }> = [
    { lookup_key: "pro", display_name: "Pro" },
  ],
) {
  return {
    object: "list" as const,
    items: items.map((i) => ({
      object: "entitlement" as const,
      id: `ent_${i.lookup_key}`,
      project_id: TEST_RC_PROJECT_ID,
      lookup_key: i.lookup_key,
      display_name: i.display_name ?? i.lookup_key,
      state: "active",
      created_at: Date.now() - 86400000,
    })),
    next_page: null,
    url: "/v2/projects/.../entitlements",
  };
}

// Builds a /v2/projects/{id}/products response (project-scoped product
// definitions). `store_identifier` is the App Store / Play Store SKU — the
// human-readable form we surface as `rc_product`. The default maps the
// `prod_test` product_id used by `buildSubscriptionsResponse` to the
// `premium_monthly` SKU asserted by most baseline tests.
function buildProjectProductsResponse(
  items: Array<{ id: string; store_identifier: string }> = [
    { id: "prod_test", store_identifier: "premium_monthly" },
  ],
) {
  return {
    object: "list" as const,
    items: items.map((i) => ({
      object: "product" as const,
      id: i.id,
      store_identifier: i.store_identifier,
      display_name: i.store_identifier,
      type: "subscription",
      state: "active",
      app_id: "app_test",
    })),
    next_page: null,
    url: "/v2/projects/.../products",
  };
}

function buildSubscriptionsResponse(
  items: Array<{
    id?: string;
    status?: string;
    auto_renewal_status?: string;
    current_period_starts_at?: number;
    current_period_ends_at?: number | null;
    gives_access?: boolean;
  }> = [],
) {
  const now = Date.now();
  return {
    object: "list" as const,
    items: items.map((i, idx) => ({
      object: "subscription" as const,
      id: i.id ?? `sub_test_${idx}`,
      customer_id: "test",
      product_id: "prod_test",
      starts_at: i.current_period_starts_at ?? now,
      current_period_starts_at: i.current_period_starts_at ?? now,
      current_period_ends_at: i.current_period_ends_at ?? now + 86400000 * 30,
      ends_at: i.current_period_ends_at ?? now + 86400000 * 30,
      status: i.status ?? "active",
      auto_renewal_status: i.auto_renewal_status,
      gives_access: i.gives_access ?? true,
      store: "app_store",
      ownership: "purchased",
    })),
    next_page: null,
    url: "/v2/projects/.../subscriptions",
  };
}

function buildNonSubscriptionsResponse(
  items: Array<{
    id?: string;
    product_id?: string;
    purchased_at?: number;
    store?: string;
    revenue_in_usd?: { gross?: number; currency?: string };
  }> = [],
) {
  return {
    object: "list" as const,
    items: items.map((i, idx) => ({
      object: "purchase" as const,
      id: i.id ?? `purchase_test_${idx}`,
      customer_id: "test",
      product_id: i.product_id ?? "prod_test",
      purchased_at: i.purchased_at ?? Date.now(),
      store: i.store ?? "app_store",
      revenue_in_usd: i.revenue_in_usd,
    })),
    next_page: null,
    url: "/v2/projects/.../purchases",
  };
}

function buildCustomerAttributesResponse(
  items: Array<{ name: string; value: string; updated_at?: number }> = [],
) {
  return {
    object: "customer" as const,
    id: "rc_user_123",
    project_id: TEST_RC_PROJECT_ID,
    first_seen_at: Date.now() - 86400000,
    last_seen_at: Date.now(),
    last_seen_country: "US",
    last_seen_platform: "iOS",
    last_seen_platform_version: "17.0",
    last_seen_app_version: "1.0.0",
    attributes: {
      object: "list" as const,
      items: items.map((i) => ({
        object: "customer.attribute" as const,
        name: i.name,
        value: i.value,
        updated_at: i.updated_at ?? Date.now(),
      })),
      next_page: null,
      url: "/v2/projects/.../customers/.../attributes",
    },
  };
}

// Builds a bare /v2/projects/{id}/customers/{id} response (no expand) — the
// shape of buildCustomerAttributesResponse minus `attributes`. RC resolves
// aliases on this endpoint: requesting an anonymous `$RCAnonymousID:*` ID
// returns the canonical customer, so `id` here is the canonical app_user_id.
function buildCustomerResponse(id: string) {
  return {
    object: "customer" as const,
    id,
    project_id: TEST_RC_PROJECT_ID,
    first_seen_at: Date.now() - 86400000,
    last_seen_at: Date.now(),
    last_seen_country: "US",
    last_seen_platform: "iOS",
    last_seen_platform_version: "17.0",
    last_seen_app_version: "1.0.0",
  };
}

/**
 * Install a fetch mock that handles the V2 /projects lookup, the
 * /customers/{id}/active_entitlements call, the /customers/{id}/subscriptions
 * call, the /customers/{id}?expand=attributes call, and the bare
 * /customers/{id} call. Returns a cleanup function.
 */
function mockRevenueCatV2(options: {
  entitlementsResponse?: unknown;
  entitlementsStatus?: number;
  subscriptionsResponse?: unknown;
  subscriptionsStatus?: number;
  nonSubscriptionsResponse?: unknown;
  nonSubscriptionsStatus?: number;
  attributesResponse?: unknown;
  attributesStatus?: number;
  projectEntitlementsResponse?: unknown;
  projectEntitlementsStatus?: number;
  projectProductsResponse?: unknown;
  projectProductsStatus?: number;
  customerResponse?: unknown;
  customerStatus?: number;
  captureAuthHeader?: (header: string | null) => void;
  capturedUrl?: (url: string) => void;
}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    options.capturedUrl?.(url);
    // Project-scoped entitlement/product list endpoints. URLs look like
    // /v2/projects/{id}/entitlements (no `/customers/`); match those before the
    // generic `/v2/projects` lookup falls through.
    if (url.includes("api.revenuecat.com/v2/projects") && !url.includes("/customers/") && url.includes("/entitlements")) {
      const status = options.projectEntitlementsStatus ?? 200;
      const body = options.projectEntitlementsResponse ?? buildProjectEntitlementsResponse();
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.revenuecat.com/v2/projects") && !url.includes("/customers/") && url.includes("/products")) {
      const status = options.projectProductsStatus ?? 200;
      const body = options.projectProductsResponse ?? buildProjectProductsResponse();
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.revenuecat.com/v2/projects") && !url.includes("/customers/")) {
      // /v2/projects lookup
      return new Response(JSON.stringify(buildProjectsResponse()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.revenuecat.com/v2/projects") && url.includes("/active_entitlements")) {
      if (options.captureAuthHeader) {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        options.captureAuthHeader(headers["Authorization"] ?? null);
      }
      const status = options.entitlementsStatus ?? 200;
      const body = status === 404
        ? { code: 7259, message: "Customer not found." }
        : options.entitlementsResponse ?? buildActiveEntitlementsResponse();
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.revenuecat.com/v2/projects") && url.includes("/subscriptions")) {
      const status = options.subscriptionsStatus ?? 200;
      const body = options.subscriptionsResponse ?? buildSubscriptionsResponse();
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.revenuecat.com/v2/projects") && url.includes("/purchases")) {
      const status = options.nonSubscriptionsStatus ?? 200;
      const body = options.nonSubscriptionsResponse ?? buildNonSubscriptionsResponse();
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("api.revenuecat.com/v2/projects") && url.includes("expand=attributes")) {
      const status = options.attributesStatus ?? 200;
      const body = status === 404
        ? { code: 7259, message: "Customer not found." }
        : options.attributesResponse ?? buildCustomerAttributesResponse();
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    // Bare /customers/{id} GET (no sub-resource, no expand) — used by the
    // webhook's anonymous-ID alias resolution. MUST stay last: routing is
    // substring-based, so this catch-all would shadow the /active_entitlements,
    // /subscriptions, /purchases, and expand=attributes branches above if it
    // were checked first.
    if (url.includes("api.revenuecat.com/v2/projects") && url.includes("/customers/")) {
      const status = options.customerStatus ?? 200;
      const body = status === 404
        ? { code: 7259, message: "Customer not found." }
        : options.customerResponse ?? buildCustomerResponse("rc_user_123");
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}

// ==========================================================================
// WEBHOOK TESTS
// ==========================================================================

describe("POST /v1/webhooks/revenuecat/:projectId", () => {
  it("processes INITIAL_PURCHASE and sets user properties", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE"),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });

    const props = await getUserProperties("rc_user_123");
    expect(props).toMatchObject({
      rc_subscriber: "true",
      rc_status: "active",
      rc_product: "premium_monthly",
      rc_entitlements: "pro",
      rc_last_purchase: "9.99 USD",
      rc_period_type: "normal",
      rc_billing_period: "monthly",
    });
  });

  it("records rc_period_type=trial for a TRIAL INITIAL_PURCHASE event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_trial_user");

    const now = Date.now();
    const threeDaysLater = now + 86400000 * 3;
    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE", {
        app_user_id: "rc_trial_user",
        original_app_user_id: "rc_trial_user",
        aliases: ["rc_trial_user"],
        period_type: "TRIAL",
        price: 0,
        price_in_purchased_currency: 0,
        purchased_at_ms: now,
        expiration_at_ms: threeDaysLater,
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_trial_user");
    expect(props?.rc_period_type).toBe("trial");
    expect(props?.rc_billing_period).toBe("weekly");
    expect(props?.rc_subscriber).toBe("true");
  });

  it("processes RENEWAL event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("RENEWAL", { is_trial_conversion: false }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_subscriber).toBe("true");
    expect(props?.rc_status).toBe("active");
  });

  it("processes CANCELLATION event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("CANCELLATION", {
        cancel_reason: "UNSUBSCRIBE",
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_subscriber).toBe("false");
    expect(props?.rc_status).toBe("cancelled");
    expect(props?.rc_will_renew).toBe("false");
  });

  it("preserves rc_period_type=trial on CANCELLATION during trial (for red Trial badge)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_trial_cancel_user");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("CANCELLATION", {
        app_user_id: "rc_trial_cancel_user",
        original_app_user_id: "rc_trial_cancel_user",
        aliases: ["rc_trial_cancel_user"],
        period_type: "TRIAL",
        cancel_reason: "UNSUBSCRIBE",
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_trial_cancel_user");
    expect(props?.rc_period_type).toBe("trial");
    expect(props?.rc_subscriber).toBe("false");
    expect(props?.rc_status).toBe("cancelled");
    expect(props?.rc_will_renew).toBe("false");
  });

  it("processes BILLING_ISSUE event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("BILLING_ISSUE"),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_status).toBe("billing_issue");
  });

  it("processes EXPIRATION event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("EXPIRATION", {
        expiration_reason: "UNSUBSCRIBE",
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_subscriber).toBe("false");
    expect(props?.rc_status).toBe("expired");
  });

  it("processes UNCANCELLATION event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("UNCANCELLATION"),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_subscriber).toBe("true");
    expect(props?.rc_status).toBe("active");
    expect(props?.rc_will_renew).toBe("true");
  });

  it("processes NON_RENEWING_PURCHASE event as paid lifetime IAP", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_lifetime_user");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("NON_RENEWING_PURCHASE", {
        app_user_id: "rc_lifetime_user",
        original_app_user_id: "rc_lifetime_user",
        aliases: ["rc_lifetime_user"],
        product_id: "pro_lifetime",
        period_type: "NORMAL",
        expiration_at_ms: null,
        price: 5.27,
        price_in_purchased_currency: 5.27,
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_lifetime_user");
    expect(props?.rc_subscriber).toBe("true"); // drives "Paid" badge
    expect(props?.rc_status).toBe("active");
    expect(props?.rc_will_renew).toBe("false");
    expect(props?.rc_period_type).toBe("lifetime");
    expect(props?.rc_billing_period).toBe("lifetime");
    expect(props?.rc_product).toBe("pro_lifetime");
  });

  it("processes PRODUCT_CHANGE event", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("PRODUCT_CHANGE", {
        new_product_id: "premium_annual",
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_subscriber).toBe("true");
    expect(props?.rc_status).toBe("active");
    expect(props?.rc_product).toBe("premium_monthly"); // product_id stays the original
  });

  it("falls back to original_app_user_id when app_user_id is null", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("original_user");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE", {
        app_user_id: null,
        original_app_user_id: "original_user",
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("original_user");
    expect(props?.rc_subscriber).toBe("true");
  });

  it("creates app_users row if user does not exist yet", async () => {
    await createRevenueCatIntegration();
    // No ingestEvent — user doesn't exist in app_users

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE", {
        app_user_id: "new_user_from_rc",
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("new_user_from_rc");
    expect(props?.rc_subscriber).toBe("true");
  });

  it("merges properties with existing ones (does not overwrite)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    // Set an existing property via user properties endpoint
    await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "rc_user_123", properties: { custom_tier: "gold" } },
    });

    // Now webhook comes in
    await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE"),
    });

    const props = await getUserProperties("rc_user_123");
    expect(props?.custom_tier).toBe("gold"); // preserved
    expect(props?.rc_subscriber).toBe("true"); // added
  });

  it("returns 401 for wrong webhook secret", async () => {
    await createRevenueCatIntegration();

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: "Bearer wrong_secret" },
      payload: buildWebhookPayload("INITIAL_PURCHASE"),
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatch(/Invalid webhook secret/);
  });

  it("returns 404 for non-existent project", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${randomUUID()}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE"),
    });

    expect(res.statusCode).toBe(404);
  });

  it("returns 404 for disabled integration", async () => {
    await createRevenueCatIntegration({ enabled: false });

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE"),
    });

    expect(res.statusCode).toBe(404);
  });

  it("returns 400 for missing event in payload", async () => {
    await createRevenueCatIntegration();

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: { api_version: "1.0" },
    });

    expect(res.statusCode).toBe(400);
  });

  it("handles TEST event type gracefully (no properties set)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("TEST", {
        product_id: undefined,
        entitlement_ids: undefined,
        price_in_purchased_currency: undefined,
        currency: undefined,
      }),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });

    // No properties should be set for TEST events
    const props = await getUserProperties("rc_user_123");
    expect(props).toBeNull();
  });

  it("parses ASA attribution from subscriber_attributes on webhook", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_attr_user");

    const now = Date.now();
    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE", {
        app_user_id: "rc_attr_user",
        original_app_user_id: "rc_attr_user",
        aliases: ["rc_attr_user"],
        subscriber_attributes: {
          "$mediaSource": { value: "Apple Search Ads", updated_at_ms: now },
          "$campaign": { value: "camp_one", updated_at_ms: now },
          "$adGroup": { value: "adgroup_a", updated_at_ms: now },
          "$keyword": { value: "ring lights", updated_at_ms: now },
        },
      }),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_attr_user");
    expect(props?.attribution_source).toBe("apple_search_ads");
    expect(props?.asa_campaign_name).toBe("camp_one");
    expect(props?.asa_ad_group_name).toBe("adgroup_a");
    expect(props?.asa_keyword).toBe("ring lights");
    // Subscription props still applied alongside
    expect(props?.rc_subscriber).toBe("true");
  });

  it("webhook per-field merge does not overwrite existing attribution_source", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("already_attr_user");

    // Seed with Apple-live attribution first
    await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: {
        user_id: "already_attr_user",
        properties: {
          attribution_source: "apple_search_ads",
          asa_campaign_id: "542370539",
        },
      },
    });

    const now = Date.now();
    await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("RENEWAL", {
        app_user_id: "already_attr_user",
        original_app_user_id: "already_attr_user",
        aliases: ["already_attr_user"],
        subscriber_attributes: {
          "$mediaSource": { value: "Apple Search Ads", updated_at_ms: now },
          "$campaign": { value: "rc_campaign", updated_at_ms: now },
          "$keyword": { value: "rc_kw", updated_at_ms: now },
        },
      }),
    });

    const props = await getUserProperties("already_attr_user");
    // attribution_source and id field preserved
    expect(props?.attribution_source).toBe("apple_search_ads");
    expect(props?.asa_campaign_id).toBe("542370539");
    // Name + keyword layered on
    expect(props?.asa_campaign_name).toBe("rc_campaign");
    expect(props?.asa_keyword).toBe("rc_kw");
  });

  it("webhook ignores non-ASA subscriber_attributes", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_non_asa_user");

    const now = Date.now();
    await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("INITIAL_PURCHASE", {
        app_user_id: "rc_non_asa_user",
        original_app_user_id: "rc_non_asa_user",
        aliases: ["rc_non_asa_user"],
        subscriber_attributes: {
          "$mediaSource": { value: "Facebook Ads", updated_at_ms: now },
          "$campaign": { value: "meta_xyz", updated_at_ms: now },
        },
      }),
    });

    const props = await getUserProperties("rc_non_asa_user");
    expect(props?.attribution_source).toBeUndefined();
    expect(props?.asa_campaign_name).toBeUndefined();
    expect(props?.rc_subscriber).toBe("true");
  });

  it("skips webhook auth when webhook_secret is not configured", async () => {
    await createRevenueCatIntegration({ webhookSecret: "" });
    await ingestEvent("rc_user_123");

    // Empty webhook_secret means no auth check — webhook should work without auth header
    const res = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      payload: buildWebhookPayload("INITIAL_PURCHASE"),
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("rc_user_123");
    expect(props?.rc_subscriber).toBe("true");
  });

  // TRANSFER events lack app_user_id/original_app_user_id; affected users live
  // in transferred_from/transferred_to and the webhook re-syncs each non-anon
  // user from RC's V2 API in the background.

  it("TRANSFER triggers per-user RC resync for real user IDs and skips $RCAnonymousID entries", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("xfer_real_user");

    const calledUrls: string[] = [];
    const cleanup = mockRevenueCatV2({
      capturedUrl: (url) => calledUrls.push(url),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("TRANSFER", {
          app_user_id: undefined,
          original_app_user_id: undefined,
          aliases: undefined,
          product_id: undefined,
          entitlement_ids: undefined,
          period_type: undefined,
          purchased_at_ms: undefined,
          expiration_at_ms: undefined,
          currency: undefined,
          price: undefined,
          price_in_purchased_currency: undefined,
          country_code: undefined,
          transaction_id: undefined,
          original_transaction_id: undefined,
          transferred_from: ["xfer_real_user"],
          transferred_to: ["$RCAnonymousID:abc123def456"],
        }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });

      // Fire-and-forget resync runs after the webhook acks
      await new Promise((r) => setTimeout(r, 300));

      const customerCalls = calledUrls.filter((u) => u.includes("/customers/"));
      expect(customerCalls.some((u) => u.includes(encodeURIComponent("xfer_real_user")))).toBe(true);
      expect(customerCalls.some((u) => u.includes("RCAnonymousID"))).toBe(false);

      const props = await getUserProperties("xfer_real_user");
      expect(props?.rc_subscriber).toBe("true");
    } finally {
      cleanup();
    }
  });

  it("TRANSFER with only $RCAnonymousID candidates makes no RC API calls", async () => {
    await createRevenueCatIntegration();

    const calledUrls: string[] = [];
    const cleanup = mockRevenueCatV2({
      capturedUrl: (url) => calledUrls.push(url),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("TRANSFER", {
          app_user_id: undefined,
          original_app_user_id: undefined,
          aliases: undefined,
          transferred_from: ["$RCAnonymousID:foo"],
          transferred_to: ["$RCAnonymousID:bar"],
        }),
      });

      expect(res.statusCode).toBe(200);

      // Allow time for any (unwanted) fire-and-forget calls to land
      await new Promise((r) => setTimeout(r, 100));

      expect(calledUrls).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it("TRANSFER acks 200 even when the per-user RC fetch fails", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("xfer_will_fail");

    const cleanup = mockRevenueCatV2({ entitlementsStatus: 500 });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("TRANSFER", {
          app_user_id: undefined,
          original_app_user_id: undefined,
          aliases: undefined,
          transferred_from: ["xfer_will_fail"],
          transferred_to: [],
        }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });

      // Let the fire-and-forget resync hit the failing endpoint and log
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      cleanup();
    }
  });

  // Standard events under a `$RCAnonymousID:*` app_user_id (purchase made
  // before the SDK aliased the user) are translated to the canonical customer
  // via RC's V2 customers endpoint — writing under the anonymous id would
  // create a phantom app_users row that hoards the subscription props and
  // revenue instead of the real user.

  it("resolves anonymous app_user_id to the canonical customer and writes properties there", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("canonical_user");

    const anonId = "$RCAnonymousID:abc123def456";
    const calledUrls: string[] = [];
    const cleanup = mockRevenueCatV2({
      customerResponse: buildCustomerResponse("canonical_user"),
      capturedUrl: (url) => calledUrls.push(url),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("INITIAL_PURCHASE", {
          app_user_id: anonId,
          original_app_user_id: anonId,
          aliases: [anonId],
        }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });

      // Fire-and-forget resync runs after the webhook acks
      await new Promise((r) => setTimeout(r, 300));

      // Properties landed on the canonical user…
      const props = await getUserProperties("canonical_user");
      expect(props).toMatchObject({
        rc_subscriber: "true",
        rc_status: "active",
        rc_product: "premium_monthly",
      });
      // …and NO phantom row was created for the anonymous id.
      expect(await appUserRowExists(anonId)).toBe(false);

      // The alias lookup hit the bare customers endpoint with the anonymous id…
      const bareCustomerCalls = calledUrls.filter((u) => /\/customers\/[^/?]+$/.test(u));
      expect(bareCustomerCalls.some((u) => u.includes(encodeURIComponent(anonId)))).toBe(true);
      // …and the background resync targeted the canonical id, never the anonymous one.
      const resyncCalls = calledUrls.filter((u) => u.includes("/active_entitlements"));
      expect(resyncCalls.some((u) => u.includes("canonical_user"))).toBe(true);
      expect(calledUrls.filter((u) => u.includes("/active_entitlements") || u.includes("/subscriptions") || u.includes("/purchases")).some((u) => u.includes("RCAnonymousID"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("acks without writing when the canonical customer id is still anonymous (never aliased)", async () => {
    await createRevenueCatIntegration();

    const anonId = "$RCAnonymousID:neveraliased01";
    const calledUrls: string[] = [];
    const cleanup = mockRevenueCatV2({
      customerResponse: buildCustomerResponse(anonId),
      capturedUrl: (url) => calledUrls.push(url),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("INITIAL_PURCHASE", {
          app_user_id: anonId,
          original_app_user_id: anonId,
          aliases: [anonId],
        }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });

      // Allow time for any (unwanted) fire-and-forget resync calls to land
      await new Promise((r) => setTimeout(r, 200));

      // No row for the anonymous id, and no resync fetches were issued.
      expect(await appUserRowExists(anonId)).toBe(false);
      const resyncCalls = calledUrls.filter(
        (u) => u.includes("/active_entitlements") || u.includes("/subscriptions") || u.includes("/purchases") || u.includes("expand=attributes"),
      );
      expect(resyncCalls).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  it("acks 200 without writing when RC reports the anonymous customer as not found", async () => {
    await createRevenueCatIntegration();

    const anonId = "$RCAnonymousID:gone404";
    const cleanup = mockRevenueCatV2({ customerStatus: 404 });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("INITIAL_PURCHASE", {
          app_user_id: anonId,
          original_app_user_id: anonId,
          aliases: [anonId],
        }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });
      expect(await appUserRowExists(anonId)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("returns 503 (so RC retries) when the customer lookup for an anonymous id fails", async () => {
    await createRevenueCatIntegration();

    const anonId = "$RCAnonymousID:lookup500";
    const cleanup = mockRevenueCatV2({ customerStatus: 500 });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("INITIAL_PURCHASE", {
          app_user_id: anonId,
          original_app_user_id: anonId,
          aliases: [anonId],
        }),
      });

      expect(res.statusCode).toBe(503);
      expect(await appUserRowExists(anonId)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("does not call RC's bare customers endpoint for non-anonymous webhook events", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const calledUrls: string[] = [];
    const cleanup = mockRevenueCatV2({
      capturedUrl: (url) => calledUrls.push(url),
    });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/webhooks/revenuecat/${projectId}`,
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        payload: buildWebhookPayload("INITIAL_PURCHASE"),
      });

      expect(res.statusCode).toBe(200);
      const props = await getUserProperties("rc_user_123");
      expect(props?.rc_subscriber).toBe("true");

      // Let the fire-and-forget resync land its (expected) sub-resource calls
      await new Promise((r) => setTimeout(r, 300));

      // The resync hits /customers/{id}/active_entitlements etc. and
      // /customers/{id}?expand=attributes — but the alias-resolution bare GET
      // (/customers/{id}, no sub-resource, no query) must never be issued.
      const bareCustomerCalls = calledUrls.filter((u) => /\/customers\/[^/?]+$/.test(u));
      expect(bareCustomerCalls).toHaveLength(0);
    } finally {
      cleanup();
    }
  });
});

// ==========================================================================
// SINGLE-USER SYNC TESTS (with mocked RC API)
// ==========================================================================

describe("POST /v1/projects/:projectId/integrations/revenuecat/sync/:userId", () => {
  it("fetches subscriber from RC API and updates user properties", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      // Active subscription so rc_product can be resolved via the project
      // products map (prod_test → premium_monthly).
      subscriptionsResponse: buildSubscriptionsResponse([
        { status: "active", current_period_starts_at: now, current_period_ends_at: now + 86400000 * 30 },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/rc_user_123`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.updated).toBeGreaterThanOrEqual(1);
      expect(body.properties.rc_subscriber).toBe("true");
      expect(body.properties.rc_status).toBe("active");
      expect(body.properties.rc_product).toBe("premium_monthly");
      expect(body.properties.rc_entitlements).toBe("pro");

      // Verify DB was updated
      const props = await getUserProperties("rc_user_123");
      expect(props?.rc_subscriber).toBe("true");
    } finally {
      cleanup();
    }
  });

  it("sets rc_period_type=trial and rc_billing_period=weekly for a trialing subscription", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("trial_user");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: buildSubscriptionsResponse([
        {
          status: "trialing",
          current_period_starts_at: now,
          current_period_ends_at: now + 86400000 * 3, // 3-day trial
        },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/trial_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true");
      expect(props.rc_period_type).toBe("trial");
      expect(props.rc_billing_period).toBe("weekly"); // 3 days falls in weekly bucket
    } finally {
      cleanup();
    }
  });

  it("sets rc_period_type=normal and rc_billing_period=yearly for an active yearly subscription", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("yearly_user");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: buildSubscriptionsResponse([
        {
          status: "active",
          current_period_starts_at: now,
          current_period_ends_at: now + 86400000 * 365,
        },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/yearly_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true");
      expect(props.rc_period_type).toBe("normal");
      expect(props.rc_billing_period).toBe("yearly");
    } finally {
      cleanup();
    }
  });

  it("marks a cancelled trial (status=cancelled + short period) as rc_subscriber=false, rc_period_type=trial", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("cancelled_trial_user");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      // Trial still entitled so entitlements endpoint returns an active entitlement.
      subscriptionsResponse: buildSubscriptionsResponse([
        {
          status: "cancelled",
          auto_renewal_status: "will_not_renew",
          current_period_starts_at: now - 86400000,
          current_period_ends_at: now + 86400000 * 2, // 3-day trial, mid-period
          gives_access: true,
        },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/cancelled_trial_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("false");
      expect(props.rc_period_type).toBe("trial");
      expect(props.rc_will_renew).toBe("false");
      expect(props.rc_status).toBe("cancelled");
    } finally {
      cleanup();
    }
  });

  it("marks a cancelled paid subscription (yearly) as rc_subscriber=false, rc_period_type=normal", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("cancelled_paid_user");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: buildSubscriptionsResponse([
        {
          status: "cancelled",
          auto_renewal_status: "will_not_renew",
          current_period_starts_at: now - 86400000 * 30,
          current_period_ends_at: now + 86400000 * 335, // still inside a yearly period
          gives_access: true,
        },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/cancelled_paid_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("false");
      expect(props.rc_period_type).toBe("normal");
      expect(props.rc_will_renew).toBe("false");
      expect(props.rc_status).toBe("cancelled");
    } finally {
      cleanup();
    }
  });

  it("defaults rc_will_renew=true when auto_renewal_status is missing (back-compat for existing paid users)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("legacy_paid_user");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: buildSubscriptionsResponse([
        {
          status: "active",
          // auto_renewal_status intentionally omitted
          current_period_starts_at: now,
          current_period_ends_at: now + 86400000 * 30,
        },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/legacy_paid_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true");
      expect(props.rc_will_renew).toBe("true");
      expect(props.rc_period_type).toBe("normal");
    } finally {
      cleanup();
    }
  });

  it("sync does not regress rc_status/rc_subscriber set by a prior CANCELLATION webhook (trial still entitled)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("webhook_then_sync_user");

    // 1. Webhook fires first, marking the user as cancelled during trial.
    const webhookRes = await app.inject({
      method: "POST",
      url: `/v1/webhooks/revenuecat/${projectId}`,
      headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
      payload: buildWebhookPayload("CANCELLATION", {
        app_user_id: "webhook_then_sync_user",
        original_app_user_id: "webhook_then_sync_user",
        aliases: ["webhook_then_sync_user"],
        period_type: "TRIAL",
        cancel_reason: "UNSUBSCRIBE",
      }),
    });
    expect(webhookRes.statusCode).toBe(200);

    // 2. Sync runs — user still has live entitlements (trial not yet expired)
    //    and RC reports the subscription as cancelled + will_not_renew.
    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: buildSubscriptionsResponse([
        {
          status: "cancelled",
          auto_renewal_status: "will_not_renew",
          current_period_starts_at: now - 86400000,
          current_period_ends_at: now + 86400000 * 2,
          gives_access: true,
        },
      ]),
    });
    try {
      const syncRes = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/webhook_then_sync_user`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(syncRes.statusCode).toBe(200);
    } finally {
      cleanup();
    }

    // Final DB state should still reflect the cancellation — no Paid badge regression.
    const props = await getUserProperties("webhook_then_sync_user");
    expect(props?.rc_subscriber).toBe("false");
    expect(props?.rc_status).toBe("cancelled");
    expect(props?.rc_will_renew).toBe("false");
    expect(props?.rc_period_type).toBe("trial");
  });

  it("marks admin-granted entitlement (no subs, no non-subs) as rc_period_type=promotional", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("promo_user");

    // Active entitlement, no subscription, no non-sub purchases — only RC's
    // admin "Grant" feature produces this combination.
    const cleanup = mockRevenueCatV2({
      entitlementsResponse: buildActiveEntitlementsResponse([
        { lookup_key: "pro", expires_at: null },
      ]),
      subscriptionsResponse: buildSubscriptionsResponse([]),
      nonSubscriptionsResponse: buildNonSubscriptionsResponse([]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/promo_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true");
      expect(props.rc_billing_period).toBe("lifetime");
      expect(props.rc_period_type).toBe("promotional");
      // Entitlement lookup_key resolves via project map even without a sub/non-sub.
      expect(props.rc_entitlements).toBe("pro");
      // Admin grants have no associated product — rc_product is unset.
      expect(props.rc_product).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("falls back to raw entitlement_id when the project entitlements map has no match", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("unmapped_user");

    // Active entitlement carrying an entitlement_id the project list doesn't
    // know about (e.g. recently deleted definition still attached to a
    // customer). Sync should not silently produce empty rc_entitlements;
    // surfacing the raw opaque ID is more useful than nothing.
    const cleanup = mockRevenueCatV2({
      entitlementsResponse: buildActiveEntitlementsResponse([
        { lookup_key: "unknown", expires_at: null },
      ]),
      projectEntitlementsResponse: buildProjectEntitlementsResponse([
        { lookup_key: "pro" }, // map only knows about "pro" (id = ent_pro)
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/unmapped_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_entitlements).toBe("ent_unknown");
    } finally {
      cleanup();
    }
  });

  it("falls back to raw product_id when the project products map has no match", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("unmapped_product_user");

    const cleanup = mockRevenueCatV2({
      // Subscription product_id not present in the default products map.
      subscriptionsResponse: buildSubscriptionsResponse([
        { id: "sub_unmapped" },
      ]),
      // Replace the default products list with an empty one so prod_test
      // (the buildSubscriptionsResponse default product_id) isn't translated.
      projectProductsResponse: buildProjectProductsResponse([]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/unmapped_product_user`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      // Raw RC product_id surfaces rather than empty when there's no SKU map.
      expect(props.rc_product).toBe("prod_test");
    } finally {
      cleanup();
    }
  });

  it("degrades gracefully when the project entitlements list endpoint returns 500", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("degraded_user");

    const now = Date.now();
    // List fetch fails — sync should still complete; rc_entitlements falls
    // back to raw entitlement_id, sub-derived properties remain correct.
    const cleanup = mockRevenueCatV2({
      projectEntitlementsStatus: 500,
      subscriptionsResponse: buildSubscriptionsResponse([
        { status: "active", current_period_starts_at: now, current_period_ends_at: now + 86400000 * 30 },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/degraded_user`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true");
      expect(props.rc_entitlements).toBe("ent_pro"); // raw fallback when list missing
      expect(props.rc_product).toBe("premium_monthly"); // products map still served
    } finally {
      cleanup();
    }
  });

  it("marks paid lifetime IAP (no subs, has non-sub) as rc_period_type=lifetime with revenue", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("lifetime_iap_user");

    // The "Pro Lifetime $5.27" scenario from the 3DKit bug — entitlement is
    // active because of a paid one-time IAP, not a promotional grant.
    const cleanup = mockRevenueCatV2({
      entitlementsResponse: buildActiveEntitlementsResponse([
        { lookup_key: "pro", expires_at: null },
      ]),
      subscriptionsResponse: buildSubscriptionsResponse([]),
      nonSubscriptionsResponse: buildNonSubscriptionsResponse([
        { product_id: "pro_lifetime", revenue_in_usd: { gross: 5.27 } },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/lifetime_iap_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true");
      expect(props.rc_billing_period).toBe("lifetime");
      expect(props.rc_period_type).toBe("lifetime");
      expect(props.rc_will_renew).toBe("false");
      expect(props.rc_total_revenue_usd).toBe("5.27");
    } finally {
      cleanup();
    }
  });

  it("sums sub + non-sub revenue when a user has both", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("mixed_revenue_user");

    const now = Date.now();
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: {
        object: "list" as const,
        items: [
          {
            object: "subscription" as const,
            id: "sub_1",
            customer_id: "mixed_revenue_user",
            product_id: "monthly",
            starts_at: now - 86400000 * 30,
            current_period_starts_at: now - 86400000 * 5,
            current_period_ends_at: now + 86400000 * 25,
            ends_at: now + 86400000 * 25,
            status: "active",
            gives_access: true,
            store: "app_store",
            ownership: "purchased",
            total_revenue_in_usd: { gross: 9.99, currency: "USD" },
          },
        ],
        next_page: null,
        url: "",
      },
      nonSubscriptionsResponse: buildNonSubscriptionsResponse([
        { product_id: "consumable_pack", revenue_in_usd: { gross: 2.5 } },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/mixed_revenue_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_total_revenue_usd).toBe("12.49"); // 9.99 + 2.50
      // Subscription wins for period/billing labelling.
      expect(props.rc_period_type).toBe("normal");
    } finally {
      cleanup();
    }
  });

  it("gracefully skips non-sub revenue when V2 endpoint returns 405 (unavailable)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("legacy_plan_user");

    // Older RC plans may not have the /purchases endpoint enabled — should
    // not warn-log on every sync nor zero out revenue.
    const cleanup = mockRevenueCatV2({
      subscriptionsResponse: buildSubscriptionsResponse([
        { status: "active", current_period_starts_at: Date.now(), current_period_ends_at: Date.now() + 86400000 * 30 },
      ]),
      nonSubscriptionsStatus: 405,
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/legacy_plan_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.rc_subscriber).toBe("true"); // sync still works
      // Subs revenue still applied even though non-subs endpoint was unavailable.
      // (sumLifetimeRevenueUsd returns 0 for empty total_revenue_in_usd here.)
    } finally {
      cleanup();
    }
  });

  it("returns 404 when RC API returns customer not found", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("nonexistent_user");

    const cleanup = mockRevenueCatV2({ entitlementsStatus: 404 });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/nonexistent_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json().error).toMatch(/Subscriber not found/);
    } finally {
      cleanup();
    }
  });

  it("maps a customer with no active entitlements to inactive properties", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("expired_user");

    // V2 /active_entitlements returns 200 with empty items for a customer
    // that exists but has no active subscription.
    const cleanup = mockRevenueCatV2({
      entitlementsResponse: buildActiveEntitlementsResponse([]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/expired_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().properties.rc_subscriber).toBe("false");
      expect(res.json().properties.rc_status).toBe("expired");
    } finally {
      cleanup();
    }
  });

  it("maps a lifetime (null expires_at) entitlement as active", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("lifetime_user");

    const cleanup = mockRevenueCatV2({
      entitlementsResponse: buildActiveEntitlementsResponse([
        { lookup_key: "pro", expires_at: null },
      ]),
      // Lifetime entitlement is backed by a paid one-time IAP — non-sub
      // provides the `product_id` that becomes `rc_product`. The default
      // products map has no entry for "lifetime_pro" so it falls back to
      // the raw id, which matches the assertion below.
      nonSubscriptionsResponse: buildNonSubscriptionsResponse([
        { product_id: "lifetime_pro" },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/lifetime_user`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().properties.rc_subscriber).toBe("true");
      expect(res.json().properties.rc_status).toBe("active");
      expect(res.json().properties.rc_product).toBe("lifetime_pro");
    } finally {
      cleanup();
    }
  });

  it("sends correct Authorization header to RC API", async () => {
    await createRevenueCatIntegration({ apiKey: "sk_my_special_key" });
    await ingestEvent("rc_user_123");

    let capturedAuthHeader: string | null = null;
    const cleanup = mockRevenueCatV2({
      captureAuthHeader: (h) => { capturedAuthHeader = h; },
    });
    try {
      await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/rc_user_123`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(capturedAuthHeader).toBe("Bearer sk_my_special_key");
    } finally {
      cleanup();
    }
  });

  it("returns 404 when integration is not configured", async () => {
    // No integration created

    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations/revenuecat/sync/rc_user_123`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/);
  });

  it("returns 400 for a RevenueCat anonymous ID without creating a phantom row", async () => {
    await createRevenueCatIntegration();

    const anonId = "$RCAnonymousID:singleusersync01";
    const calledUrls: string[] = [];
    const cleanup = mockRevenueCatV2({
      capturedUrl: (url) => calledUrls.push(url),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/${encodeURIComponent(anonId)}`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/anonymous/i);
      // RC's alias resolution would happily return the canonical customer's
      // data for this id — the route must reject before any RC call so no
      // phantom app_users row is created (or a deleted one resurrected).
      expect(calledUrls).toHaveLength(0);
      expect(await appUserRowExists(anonId)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("backfills ASA attribution from RC subscriber attributes on sync", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const cleanup = mockRevenueCatV2({
      attributesResponse: buildCustomerAttributesResponse([
        { name: "$mediaSource", value: "Apple Search Ads" },
        { name: "$campaign", value: "USA_main_keyword" },
        { name: "$adGroup", value: "USA_broad" },
        { name: "$keyword", value: "mockup creator" },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/rc_user_123`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.attribution_source).toBe("apple_search_ads");
      expect(props.asa_campaign_name).toBe("USA_main_keyword");
      expect(props.asa_ad_group_name).toBe("USA_broad");
      expect(props.asa_keyword).toBe("mockup creator");

      // DB was updated
      const dbProps = await getUserProperties("rc_user_123");
      expect(dbProps?.attribution_source).toBe("apple_search_ads");
      expect(dbProps?.asa_keyword).toBe("mockup creator");
    } finally {
      cleanup();
    }
  });

  it("per-field merges RC attribution without overwriting Apple-live fields", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("apple_live_user");

    // Seed user with Apple-live attribution (ids + attribution_source already set)
    await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: {
        user_id: "apple_live_user",
        properties: {
          attribution_source: "apple_search_ads",
          asa_campaign_id: "542370539",
          asa_ad_group_id: "542317095",
          asa_keyword_id: "87675432",
        },
      },
    });

    const cleanup = mockRevenueCatV2({
      attributesResponse: buildCustomerAttributesResponse([
        { name: "$mediaSource", value: "Apple Search Ads" },
        { name: "$campaign", value: "USA_main_keyword" },
        { name: "$adGroup", value: "USA_broad" },
        { name: "$keyword", value: "mockup creator" },
      ]),
    });
    try {
      await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/apple_live_user`,
        headers: { authorization: `Bearer ${token}` },
      });
    } finally {
      cleanup();
    }

    const dbProps = await getUserProperties("apple_live_user");
    // Apple-live fields preserved
    expect(dbProps?.attribution_source).toBe("apple_search_ads");
    expect(dbProps?.asa_campaign_id).toBe("542370539");
    expect(dbProps?.asa_ad_group_id).toBe("542317095");
    expect(dbProps?.asa_keyword_id).toBe("87675432");
    // RC enrichment layered on top
    expect(dbProps?.asa_campaign_name).toBe("USA_main_keyword");
    expect(dbProps?.asa_ad_group_name).toBe("USA_broad");
    expect(dbProps?.asa_keyword).toBe("mockup creator");
  });

  it("skips attribution writes when RC $mediaSource is not Apple Search Ads", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const cleanup = mockRevenueCatV2({
      attributesResponse: buildCustomerAttributesResponse([
        { name: "$mediaSource", value: "Facebook Ads" },
        { name: "$campaign", value: "meta_campaign" },
      ]),
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/rc_user_123`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      const props = res.json().properties;
      expect(props.attribution_source).toBeUndefined();
      expect(props.asa_campaign_name).toBeUndefined();
      expect(props.rc_subscriber).toBe("true"); // subscription sync still works
    } finally {
      cleanup();
    }
  });

  it("single-user sync survives RC attributes endpoint errors (fail-soft)", async () => {
    await createRevenueCatIntegration();
    await ingestEvent("rc_user_123");

    const cleanup = mockRevenueCatV2({
      attributesStatus: 500,
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/v1/projects/${projectId}/integrations/revenuecat/sync/rc_user_123`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().properties.rc_subscriber).toBe("true");
      // No attribution props since the fetch failed
      expect(res.json().properties.attribution_source).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

// ==========================================================================
// BULK SYNC JOB: ZERO-MATCH WARNING
// ==========================================================================

describe("revenuecat_sync job zero-match warning", () => {
  // The job sleeps 350ms per user, so 10 users need more than vitest's default.
  const TIMEOUT = 20_000;

  async function insertUsers(count: number) {
    const client = postgres(TEST_DB_URL, { max: 1 });
    for (let i = 0; i < count; i++) {
      await client`
        INSERT INTO app_users (project_id, user_id, is_anonymous)
        VALUES (${projectId}, ${`zero_match_user_${i}`}, false)
      `;
    }
    await client.end();
  }

  it("alerts and is not silent when the daily run finds none of a project's users", async () => {
    await createRevenueCatIntegration();
    await insertUsers(10);
    const cleanup = mockRevenueCatV2({ entitlementsStatus: 404 });
    try {
      const result = await revenuecatSyncHandler(makeJobContext(), {});
      expect(result.not_found).toBe(10);
      expect(result.errors).toBe(0);
      expect(result.projects_unmatched).toEqual([
        { project_id: projectId, warning: expect.stringContaining("different RevenueCat project") },
      ]);
      expect(result._alert).toContain(projectId);
      expect(result._silent).toBeUndefined();
    } finally {
      cleanup();
    }
  }, TIMEOUT);

  it("carries the warning on a manual single-project run", async () => {
    await createRevenueCatIntegration();
    await insertUsers(10);
    const cleanup = mockRevenueCatV2({ entitlementsStatus: 404 });
    try {
      const result = await revenuecatSyncHandler(makeJobContext(), { project_id: projectId });
      expect(result.warning).toContain("None of the 10 users");
      expect(result._alert).toBe(result.warning);
    } finally {
      cleanup();
    }
  }, TIMEOUT);

  it("stays silent for a small project with no RevenueCat matches", async () => {
    await createRevenueCatIntegration();
    await insertUsers(2);
    const cleanup = mockRevenueCatV2({ entitlementsStatus: 404 });
    try {
      const result = await revenuecatSyncHandler(makeJobContext(), {});
      expect(result.not_found).toBe(2);
      expect(result.projects_unmatched).toBeUndefined();
      expect(result._alert).toBeUndefined();
      expect(result._silent).toBe(true);
    } finally {
      cleanup();
    }
  }, TIMEOUT);

  it("stays silent when users match", async () => {
    await createRevenueCatIntegration();
    await insertUsers(10);
    const cleanup = mockRevenueCatV2({});
    try {
      const result = await revenuecatSyncHandler(makeJobContext(), {});
      expect(result.synced).toBe(10);
      expect(result._alert).toBeUndefined();
      expect(result._silent).toBe(true);
    } finally {
      cleanup();
    }
  }, TIMEOUT);
});

// ==========================================================================
// USER PROPERTIES ENDPOINT TESTS
// ==========================================================================

describe("POST /v1/identity/properties", () => {
  it("sets properties on existing user", async () => {
    await ingestEvent("user_1");

    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { plan: "premium", org: "acme" } },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ updated: true, properties: {} }); // client keys get no echo
    expect(await getUserProperties("user_1")).toEqual({ plan: "premium", org: "acme" });
  });

  it("merges properties without overwriting existing keys", async () => {
    await ingestEvent("user_1");

    await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { plan: "free", org: "acme" } },
    });

    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { plan: "premium", role: "admin" } },
    });

    expect(res.statusCode).toBe(200);
    expect(await getUserProperties("user_1")).toEqual({ plan: "premium", org: "acme", role: "admin" });
  });

  it("removes properties when value is empty string", async () => {
    await ingestEvent("user_1");

    await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { plan: "free", org: "acme" } },
    });

    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { org: "" } },
    });

    expect(res.statusCode).toBe(200);
    expect(await getUserProperties("user_1")).toEqual({ plan: "free" }); // org removed
  });

  it("creates app_users row if user does not exist", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "brand_new_user", properties: { plan: "trial" } },
    });

    expect(res.statusCode).toBe(200);
    const props = await getUserProperties("brand_new_user");
    expect(props?.plan).toBe("trial");
  });

  it("validates key length", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { ["a".repeat(51)]: "val" } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/exceeds max length/);
  });

  it("validates value length", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: { key: "a".repeat(201) } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/exceeds max length/);
  });

  it("validates total property count", async () => {
    await ingestEvent("user_1");

    const bigProps: Record<string, string> = {};
    for (let i = 0; i < 51; i++) bigProps[`key_${i}`] = "val";

    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: bigProps },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/exceeds max/);
  });

  it("requires user_id", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { properties: { plan: "free" } },
    });

    expect(res.statusCode).toBe(400);
  });

  it("requires properties to be an object", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/identity/properties",
      headers: { authorization: `Bearer ${TEST_CLIENT_KEY}` },
      payload: { user_id: "user_1", properties: "not_an_object" },
    });

    expect(res.statusCode).toBe(400);
  });
});

// ==========================================================================
// INTEGRATIONS CRUD TESTS
// ==========================================================================

describe("Integrations CRUD", () => {
  it("creates a RevenueCat integration with valid config", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test_key" } },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.provider).toBe("revenuecat");
    expect(body.enabled).toBe(true);
    expect(body.config.api_key).toBe("sk_t****"); // redacted
    expect(body.config.webhook_secret).toMatch(/^whse/); // auto-generated, redacted
    expect(body.webhook_setup).toBeDefined();
    expect(body.webhook_setup.webhook_url).toContain(`/v1/webhooks/revenuecat/${projectId}`);
    expect(body.webhook_setup.authorization_header).toMatch(/^Bearer whsec_/);
  });

  it("redacts webhook_secret in GET /integrations (only webhook_setup on POST exposes the full secret)", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test_key" } },
    });
    expect(createRes.statusCode).toBe(201);
    const fullSecret = createRes.json().webhook_setup.authorization_header.replace(/^Bearer /, "");
    expect(fullSecret).toMatch(/^whsec_/);
    expect(fullSecret.length).toBeGreaterThan(20);

    const listRes = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.statusCode).toBe(200);
    const integration = listRes.json().integrations.find(
      (i: { provider: string }) => i.provider === "revenuecat",
    );
    expect(integration.config.webhook_secret).not.toBe(fullSecret);
    expect(integration.config.webhook_secret).toMatch(/\*{4}$/);
    expect(integration.config.webhook_secret.length).toBeLessThan(20);
  });

  it("rejects unsupported provider", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "stripe", config: { api_key: "sk_test" } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Unsupported/);
  });

  it("rejects missing required config field", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: {} },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/api_key/);
  });

  it("rejects unknown config fields", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test", bogus_field: "val" } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Unknown config field/);
  });

  it("lists integrations", async () => {
    await createRevenueCatIntegration();

    const res = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().integrations).toHaveLength(1);
    expect(res.json().integrations[0].provider).toBe("revenuecat");
  });

  it("lists supported providers", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations/providers`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    const ids = res.json().providers.map((p: { id: string }) => p.id);
    expect(ids).toContain("revenuecat");
    expect(ids).toContain("apple-search-ads");
    const rc = res.json().providers.find((p: { id: string }) => p.id === "revenuecat");
    expect(rc.configFields.length).toBeGreaterThan(0);
  });

  it("updates integration config (partial update merges)", async () => {
    await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_original" } },
    });

    const res = await app.inject({
      method: "PATCH",
      url: `/v1/projects/${projectId}/integrations/revenuecat`,
      headers: { authorization: `Bearer ${token}` },
      payload: { config: { api_key: "sk_updated" } },
    });

    expect(res.statusCode).toBe(200);
    // api_key should be updated, webhook_secret still present (auto-generated at creation)
    expect(res.json().config.api_key).toMatch(/sk_u/); // redacted but present
    expect(res.json().config.webhook_secret).toMatch(/whse/); // redacted but present
  });

  it("toggles integration enabled/disabled", async () => {
    await createRevenueCatIntegration();

    const res = await app.inject({
      method: "PATCH",
      url: `/v1/projects/${projectId}/integrations/revenuecat`,
      headers: { authorization: `Bearer ${token}` },
      payload: { enabled: false },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().enabled).toBe(false);
  });

  it("soft-deletes integration", async () => {
    await createRevenueCatIntegration();

    const res = await app.inject({
      method: "DELETE",
      url: `/v1/projects/${projectId}/integrations/revenuecat`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().deleted).toBe(true);

    // Should no longer appear in list
    const listRes = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.json().integrations).toHaveLength(0);
  });

  it("prevents duplicate integration for same provider", async () => {
    await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test" } },
    });

    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test_2" } },
    });

    expect(res.statusCode).toBe(409);
  });

  it("restores soft-deleted integration on re-create", async () => {
    await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_old" } },
    });

    await app.inject({
      method: "DELETE",
      url: `/v1/projects/${projectId}/integrations/revenuecat`,
      headers: { authorization: `Bearer ${token}` },
    });

    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_new" } },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().enabled).toBe(true);
  });

  it("auto-generates webhook_secret and returns webhook_setup on creation", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test_key" } },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.webhook_setup).toBeDefined();
    expect(body.webhook_setup.authorization_header).toMatch(/^Bearer whsec_[a-f0-9]{48}$/);
    expect(body.webhook_setup.webhook_url).toContain(`/v1/webhooks/revenuecat/${projectId}`);
    // Config should have redacted auto-generated secret
    expect(body.config.webhook_secret).toMatch(/^whse/);
  });

  it("does not include webhook_setup in list response", async () => {
    await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test_key" } },
    });

    const res = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().integrations[0].webhook_setup).toBeUndefined();
  });

  it("re-reveals the same webhook_secret via GET webhook-setup after creation", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/integrations`,
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: "revenuecat", config: { api_key: "sk_test_key" } },
    });
    expect(createRes.statusCode).toBe(201);
    const originalAuthHeader = createRes.json().webhook_setup.authorization_header;

    const revealRes = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations/revenuecat/webhook-setup`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(revealRes.statusCode).toBe(200);
    const body = revealRes.json();
    expect(body.webhook_setup).toBeDefined();
    expect(body.webhook_setup.authorization_header).toBe(originalAuthHeader);
    expect(body.webhook_setup.webhook_url).toContain(`/v1/webhooks/revenuecat/${projectId}`);
    expect(body.webhook_setup.environment).toBeDefined();
    expect(body.webhook_setup.events_filter).toBeDefined();
  });

  it("returns 404 from GET webhook-setup when no integration exists", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/v1/projects/${projectId}/integrations/revenuecat/webhook-setup`,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/not found/i);
  });
});
