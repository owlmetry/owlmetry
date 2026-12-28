import { eq, sql } from "drizzle-orm";
import type { Db } from "@owlmetry/db";
import { apps, events, appUsers, appUserApps, metricEvents, funnelEvents } from "@owlmetry/db";
import { ANONYMOUS_ID_PREFIX, parseMetricMessage, parseFunnelStepMessage } from "@owlmetry/shared";
import {
  MAX_CUSTOM_ATTRIBUTE_VALUE_LENGTH,
  LOG_LEVELS,
  RESERVED_ATTRIBUTE_VALUE_LENGTH_OVERRIDES,
} from "@owlmetry/shared";
import type { IngestEventPayload } from "@owlmetry/shared";
import type { FastifyBaseLogger } from "fastify";

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** varchar lengths of the context columns in packages/db/src/schema.ts. A longer value fails the INSERT of the whole batch. */
export const EVENT_COLUMN_LIMITS = {
  screen_name: 255,
  os_version: 50,
  app_version: 50,
  sdk_name: 50,
  sdk_version: 50,
  device_model: 100,
  build_number: 50,
  locale: 20,
  preferred_language: 35,
} as const;

/** Extra limits for web client keys only: the key is public, so anyone can send events with it. */
export const WEB_EVENT_LIMITS = { message: 2000, sourceModule: 255, attributeKeys: 64, attributeKeyLength: 64 } as const;

const MAX_USER_ID_LENGTH = 255;

/** varchar length of metric_events.metric_slug and funnel_events.step_name. */
const MAX_DERIVED_NAME_LENGTH = 255;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * Removes U+0000 and unpaired surrogates. Postgres rejects both in jsonb, and
 * U+0000 in text, which would fail the INSERT of the whole batch.
 */
export function cleanText(value: string): string {
  // With the u flag, \p{Cs} matches only a surrogate that is not part of a pair.
  return value.replace(/[\0\p{Cs}]/gu, "");
}

/** Cleans, then cuts to `max` UTF-16 units without splitting a surrogate pair. */
function clipText(value: string, max: number): string {
  const text = cleanText(value);
  return text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : text;
}

/** Text for a nullable column: null when the value is absent or nothing is left after cleaning. */
export function clipColumn(value: unknown, max: number): string | null {
  return isAbsent(value) ? null : clipText(String(value), max) || null;
}

/**
 * Parse the Cloudflare `CF-IPCountry` header into a normalized 2-letter ISO
 * country code. Returns null for missing, unknown (`XX`), Tor (`T1`), or any
 * value that isn't two letters. Case-insensitive; result is uppercase.
 */
export function parseCountryHeader(
  value: string | string[] | undefined
): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw || typeof raw !== "string") return null;
  const normalized = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(normalized)) return null;
  if (normalized === "XX" || normalized === "T1") return null;
  return normalized;
}

/**
 * Resolve the country code for an ingested row given the request's
 * `CF-IPCountry` header and the app's platform. Backend apps' requests come
 * from the customer's server (a hosting datacenter), not real users — the
 * header value is meaningless there, so it's dropped.
 */
export function resolveIngestCountryCode(
  header: string | string[] | undefined,
  platform: string
): string | null {
  if (platform === "backend") return null;
  return parseCountryHeader(header);
}

/**
 * Validates one event and returns the rejection message, or null. A value that
 * fails the INSERT is either rejected here or cleaned and clipped in buildEventRow,
 * because one bad event would otherwise lose its whole batch.
 *
 * For client_event_id, user_id and custom_attributes, null and "" count as absent.
 * `maxAgeDays` also rejects timestamps older than that many days. `webClientKey`
 * also applies WEB_EVENT_LIMITS.
 */
export function validateEventPayload(
  payload: IngestEventPayload,
  index: number,
  options?: { maxAgeDays?: number; webClientKey?: boolean }
): string | null {
  if (!isPlainObject(payload)) {
    return `events[${index}]: must be an object`;
  }
  if (typeof payload.message !== "string" || !cleanText(payload.message)) {
    return `events[${index}]: message is required and must be a string`;
  }
  if (!payload.level || !LOG_LEVELS.includes(payload.level as any)) {
    return `events[${index}]: level must be one of ${LOG_LEVELS.join(", ")}`;
  }
  if (!payload.session_id || typeof payload.session_id !== "string") {
    return `events[${index}]: session_id is required and must be a string`;
  }
  if (!UUID_REGEX.test(payload.session_id)) {
    return `events[${index}]: session_id must be a UUID`;
  }
  const clientEventId: unknown = payload.client_event_id;
  if (!isAbsent(clientEventId) && (typeof clientEventId !== "string" || !UUID_REGEX.test(clientEventId))) {
    return `events[${index}]: client_event_id must be a UUID`;
  }
  // A numeric id is stored as text. Clipping a long id would merge users, so it is rejected.
  const userId: unknown = typeof payload.user_id === "number" ? String(payload.user_id) : payload.user_id;
  if (!isAbsent(userId) && (typeof userId !== "string" || userId.length > MAX_USER_ID_LENGTH)) {
    return `events[${index}]: user_id must be a string of at most ${MAX_USER_ID_LENGTH} characters`;
  }
  const attributes: unknown = payload.custom_attributes;
  if (!isAbsent(attributes) && !isPlainObject(attributes)) {
    return `events[${index}]: custom_attributes must be an object`;
  }
  if (options?.webClientKey) {
    if (payload.message.length > WEB_EVENT_LIMITS.message) {
      return `events[${index}]: message exceeds ${WEB_EVENT_LIMITS.message} characters`;
    }
    // Measured as stored. A non-string is rejected, because String(value) can be far longer than value.length.
    const sourceModule: unknown = payload.source_module;
    if (
      !isAbsent(sourceModule) &&
      (typeof sourceModule !== "string" || cleanText(sourceModule).length > WEB_EVENT_LIMITS.sourceModule)
    ) {
      return `events[${index}]: source_module must be a string of at most ${WEB_EVENT_LIMITS.sourceModule} characters`;
    }
    const keys = Object.keys(attributes || {});
    if (keys.length > WEB_EVENT_LIMITS.attributeKeys) {
      return `events[${index}]: too many custom_attributes keys (max ${WEB_EVENT_LIMITS.attributeKeys})`;
    }
    if (keys.some((key) => key.length > WEB_EVENT_LIMITS.attributeKeyLength)) {
      return `events[${index}]: custom_attributes key exceeds ${WEB_EVENT_LIMITS.attributeKeyLength} characters`;
    }
  }
  if (payload.timestamp) {
    const parsed = new Date(payload.timestamp);
    if (isNaN(parsed.getTime())) {
      return `events[${index}]: timestamp must be a valid ISO 8601 date`;
    }
    const now = Date.now();
    if (parsed.getTime() > now + 5 * 60_000) {
      return `events[${index}]: timestamp cannot be more than 5 minutes in the future`;
    }
    if (options?.maxAgeDays !== undefined) {
      if (parsed.getTime() < now - options.maxAgeDays * 24 * 60 * 60 * 1000) {
        return `events[${index}]: timestamp cannot be more than ${options.maxAgeDays} days in the past`;
      }
    }
  }
  return null;
}

export function truncateCustomAttributes(
  customAttributes: Record<string, string> | undefined
): Record<string, string> | null {
  if (!customAttributes) return null;
  const truncated: Record<string, string> = {};
  for (const [k, v] of Object.entries(customAttributes)) {
    const key = cleanText(k);
    // hasOwn: a key such as "constructor" must not find an inherited member.
    const cap = Object.hasOwn(RESERVED_ATTRIBUTE_VALUE_LENGTH_OVERRIDES, key)
      ? RESERVED_ATTRIBUTE_VALUE_LENGTH_OVERRIDES[key]
      : MAX_CUSTOM_ATTRIBUTE_VALUE_LENGTH;
    truncated[key] = clipText(String(v), cap);
  }
  return truncated;
}

/** Expects an event that passed validateEventPayload. */
export function buildEventRow(
  e: IngestEventPayload,
  app_id: string,
  api_key_id: string | null,
  country_code: string | null = null,
): typeof events.$inferInsert {
  const isDev: unknown = e.is_dev;
  return {
    app_id,
    // Lower case as Postgres returns it, so callers can compare it with stored ids (Swift sends upper case).
    client_event_id: e.client_event_id ? e.client_event_id.toLowerCase() : null,
    session_id: e.session_id,
    user_id: clipColumn(e.user_id, Infinity),
    api_key_id,
    level: e.level,
    source_module: clipColumn(e.source_module, Infinity),
    message: cleanText(e.message),
    screen_name: clipColumn(e.screen_name, EVENT_COLUMN_LIMITS.screen_name),
    custom_attributes: truncateCustomAttributes(e.custom_attributes),
    environment: e.environment || null,
    os_version: clipColumn(e.os_version, EVENT_COLUMN_LIMITS.os_version),
    app_version: clipColumn(e.app_version, EVENT_COLUMN_LIMITS.app_version),
    sdk_name: clipColumn(e.sdk_name, EVENT_COLUMN_LIMITS.sdk_name),
    sdk_version: clipColumn(e.sdk_version, EVENT_COLUMN_LIMITS.sdk_version),
    device_model: clipColumn(e.device_model, EVENT_COLUMN_LIMITS.device_model),
    build_number: clipColumn(e.build_number, EVENT_COLUMN_LIMITS.build_number),
    locale: clipColumn(e.locale, EVENT_COLUMN_LIMITS.locale),
    preferred_language: clipColumn(e.preferred_language, EVENT_COLUMN_LIMITS.preferred_language),
    country_code,
    is_dev: isDev === true || isDev === "true",
    timestamp: e.timestamp ? new Date(e.timestamp) : new Date(),
  };
}

/**
 * True when Postgres accepts the value for a varchar(max) column. As Postgres does,
 * this counts code points and allows spaces past the limit.
 */
function fitsVarchar(value: string, max: number): boolean {
  return value.length <= max || [...value].slice(max).every((char) => char === " ");
}

function isInt4(value: number): boolean {
  return (value | 0) === value;
}

/** Skips an event whose slug or duration does not fit its column: it would fail the INSERT of all rows. */
export function buildMetricRows(
  validEvents: Array<typeof events.$inferInsert>,
  api_key_id: string | null,
): Array<typeof metricEvents.$inferInsert> {
  const rows: Array<typeof metricEvents.$inferInsert> = [];
  for (const ev of validEvents) {
    const parsed = parseMetricMessage(ev.message);
    if (!parsed) continue;

    const attrs = ev.custom_attributes ?? {};
    const durationMs = attrs.duration_ms ? parseInt(attrs.duration_ms, 10) || null : null;
    if (!fitsVarchar(parsed.slug, MAX_DERIVED_NAME_LENGTH)) continue;
    if (durationMs !== null && !isInt4(durationMs)) continue;

    const trackingId = attrs.tracking_id && UUID_REGEX.test(attrs.tracking_id)
      ? attrs.tracking_id
      : null;
    rows.push({
      app_id: ev.app_id,
      session_id: ev.session_id,
      user_id: ev.user_id ?? null,
      api_key_id,
      metric_slug: parsed.slug,
      phase: parsed.phase,
      tracking_id: trackingId,
      duration_ms: durationMs,
      error: attrs.error || null,
      attributes: attrs,
      environment: ev.environment ?? null,
      os_version: ev.os_version ?? null,
      app_version: ev.app_version ?? null,
      sdk_name: ev.sdk_name ?? null,
      sdk_version: ev.sdk_version ?? null,
      device_model: ev.device_model ?? null,
      build_number: ev.build_number ?? null,
      country_code: ev.country_code ?? null,
      is_dev: ev.is_dev ?? false,
      client_event_id: ev.client_event_id || null,
      timestamp: ev.timestamp as Date,
    });
  }
  return rows;
}

/** Skips an event whose step name does not fit its column: it would fail the INSERT of all rows. */
export function buildFunnelRows(
  validEvents: Array<typeof events.$inferInsert>,
  api_key_id: string | null,
): Array<typeof funnelEvents.$inferInsert> {
  const rows: Array<typeof funnelEvents.$inferInsert> = [];
  for (const ev of validEvents) {
    // Accepts both "step:" (new) and legacy "track:" prefixed messages from older clients
    const stepName = parseFunnelStepMessage(ev.message);
    if (!stepName || !fitsVarchar(stepName, MAX_DERIVED_NAME_LENGTH)) continue;

    rows.push({
      app_id: ev.app_id,
      session_id: ev.session_id,
      user_id: ev.user_id ?? null,
      api_key_id,
      step_name: stepName,
      message: ev.message,
      screen_name: ev.screen_name ?? null,
      custom_attributes: ev.custom_attributes ?? null,
      environment: ev.environment ?? null,
      os_version: ev.os_version ?? null,
      app_version: ev.app_version ?? null,
      sdk_name: ev.sdk_name ?? null,
      sdk_version: ev.sdk_version ?? null,
      device_model: ev.device_model ?? null,
      build_number: ev.build_number ?? null,
      country_code: ev.country_code ?? null,
      is_dev: ev.is_dev ?? false,
      client_event_id: ev.client_event_id || null,
      timestamp: ev.timestamp as Date,
    });
  }
  return rows;
}

// Dual-write to metric_events and funnel_events. Awaited by callers so a
// concurrent /v1/identity/claim's UPDATE on metric_events / funnel_events
// sees a consistent view — same race that motivated awaiting upsertAppUsers.
export async function dualWriteSpecializedEvents(
  db: Db,
  validEvents: Array<typeof events.$inferInsert>,
  api_key_id: string | null,
  log: FastifyBaseLogger,
): Promise<void> {
  const metricRows = buildMetricRows(validEvents, api_key_id);
  if (metricRows.length > 0) {
    try {
      await db.insert(metricEvents).values(metricRows).execute();
    } catch (err) {
      log.warn({ err }, "Failed to dual-write metric events");
    }
  }

  const funnelRows = buildFunnelRows(validEvents, api_key_id);
  if (funnelRows.length > 0) {
    try {
      await db.insert(funnelEvents).values(funnelRows).execute();
    } catch (err) {
      log.warn({ err }, "Failed to dual-write funnel events");
    }
  }
}

// Upsert project-scoped app_users + junction entries. Now awaited by callers
// so a concurrent /v1/identity/claim sees a consistent app_users view — the
// previous fire-and-forget pattern let claim handlers query stale state and
// orphan the anon row when the SDK's setUser raced its own ingest flush.
export async function upsertAppUsers(
  db: Db,
  validEvents: Array<typeof events.$inferInsert>,
  project_id: string,
  app_id: string,
  platform: string,
  log: FastifyBaseLogger,
): Promise<void> {
  const uniqueUserIds = [...new Set(
    validEvents.map((e) => e.user_id).filter((id): id is string => !!id)
  )];
  if (uniqueUserIds.length === 0) return;

  const countryCode = validEvents.find((e) => e.country_code)?.country_code ?? null;
  const appVersion = validEvents.find((e) => e.app_version)?.app_version ?? null;
  const sdkName = validEvents.find((e) => e.sdk_name)?.sdk_name ?? null;
  const sdkVersion = validEvents.find((e) => e.sdk_version)?.sdk_version ?? null;
  const locale = validEvents.find((e) => e.locale)?.locale ?? null;
  const preferredLanguage =
    validEvents.find((e) => e.preferred_language)?.preferred_language ?? null;

  // A user is dev or prod, last-write-wins — but ONLY client (apple/android/web)
  // events drive it. Backend apps are excluded: dev/test clients routinely point
  // at production backends, so a backend's events are always "production" and
  // would mislabel a dev tester as prod. One ingest batch = one app = one device,
  // so the batch carries a single is_dev — any true wins within the batch.
  const isClientPlatform = platform !== "backend";
  const batchIsDev = isClientPlatform && validEvents.some((e) => e.is_dev);

  const userRows = uniqueUserIds.map((uid) => ({
    project_id,
    user_id: uid,
    is_anonymous: uid.startsWith(ANONYMOUS_ID_PREFIX),
    last_country_code: countryCode,
    last_app_version: appVersion,
    last_sdk_name: sdkName,
    last_sdk_version: sdkVersion,
    last_locale: locale,
    last_preferred_language: preferredLanguage,
    is_dev: batchIsDev,
  }));
  try {
    // Don't wipe a previously-resolved country/version when this batch came without one.
    const upserted = await db
      .insert(appUsers)
      .values(userRows)
      .onConflictDoUpdate({
        target: [appUsers.project_id, appUsers.user_id],
        set: {
          last_seen_at: sql`NOW()`,
          ...(countryCode ? { last_country_code: countryCode } : {}),
          ...(appVersion ? { last_app_version: appVersion } : {}),
          ...(sdkName ? { last_sdk_name: sdkName } : {}),
          ...(sdkVersion ? { last_sdk_version: sdkVersion } : {}),
          ...(locale ? { last_locale: locale } : {}),
          ...(preferredLanguage ? { last_preferred_language: preferredLanguage } : {}),
          // Backend events never overwrite a client-derived dev/prod flag.
          ...(isClientPlatform ? { is_dev: batchIsDev } : {}),
        },
      })
      .returning({ id: appUsers.id, user_id: appUsers.user_id });

    const junctionRows = upserted.map((u) => ({
      app_user_id: u.id,
      app_id,
    }));
    await db
      .insert(appUserApps)
      .values(junctionRows)
      .onConflictDoUpdate({
        target: [appUserApps.app_user_id, appUserApps.app_id],
        set: { last_seen_at: sql`NOW()` },
      })
      .execute();
  } catch (err) {
    // Preserve the historical "app_users blip doesn't fail the request"
    // guarantee — events are already committed by the caller, this is
    // the denormalised view.
    log.warn({ err }, "Failed to upsert app_users");
  }
}

/**
 * Write the app's shipped languages (Bundle.main.localizations, reported by the
 * SDK on the ingest payload) through to apps.supported_languages, but only when
 * the set differs from what's stored. Powers the localization-gap signal. SDK
 * reports are authoritative (source 'sdk') and override a prior 'manual' value.
 * Best-effort — a failure here never fails ingest. App-level, so it's persisted
 * on the apps row rather than per-event.
 */
export async function updateAppSupportedLanguages(
  db: Db,
  app_id: string,
  supportedLanguages: string[] | null | undefined,
  log: FastifyBaseLogger,
): Promise<void> {
  if (!supportedLanguages || supportedLanguages.length === 0) return;
  // Normalize: drop "Base"/blanks, trim, dedupe, sort — so the comparison and
  // the stored value are order-insensitive and stable.
  const next = [
    ...new Set(
      supportedLanguages
        .filter((l): l is string => typeof l === "string")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l !== "Base")
    ),
  ].sort();
  if (next.length === 0) return;
  try {
    const [row] = await db
      .select({ supported_languages: apps.supported_languages })
      .from(apps)
      .where(eq(apps.id, app_id))
      .limit(1);
    const current = (row?.supported_languages ?? []).slice().sort();
    if (
      current.length === next.length &&
      current.every((v, i) => v === next[i])
    ) {
      return; // unchanged — skip the write
    }
    await db
      .update(apps)
      .set({ supported_languages: next, supported_languages_source: "sdk" })
      .where(eq(apps.id, app_id));
  } catch (err) {
    log.warn({ err }, "Failed to update app supported_languages");
  }
}
