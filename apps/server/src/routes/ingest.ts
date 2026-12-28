import type { FastifyInstance } from "fastify";
import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { apps, events, eventAttachments, funnelEvents, metricEvents } from "@owlmetry/db";
import type { Db } from "@owlmetry/db";
import {
  MAX_BATCH_SIZE,
  ALLOWED_ENVIRONMENTS_FOR_PLATFORM,
} from "@owlmetry/shared";
import type { IngestRequest } from "@owlmetry/shared";
import { isWebClientKey, requirePermission } from "../middleware/auth.js";
import { createRateLimit } from "../middleware/rate-limit.js";
import {
  validateEventPayload,
  buildEventRow,
  dualWriteSpecializedEvents,
  upsertAppUsers,
  updateAppSupportedLanguages,
  resolveIngestCountryCode,
} from "../utils/event-processing.js";
import {
  resolveClaimedUserIds,
  mergeStragglerAnonAppUserRows,
} from "../utils/claimed-identity.js";

/**
 * Makes requests that carry events of the same session wait for each other until
 * the transaction ends. The next statement of the transaction then sees what the
 * earlier request inserted. Locks are taken in key order, so two batches that
 * share several sessions cannot deadlock.
 */
async function lockEventSessions(
  tx: Pick<Db, "execute">,
  app_id: string,
  sessionIds: string[]
): Promise<void> {
  const names = [...new Set(sessionIds.map((id) => `${app_id}:${id.toLowerCase()}`))];
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(key)
    FROM (
      SELECT DISTINCT hashtextextended(name, 0) AS key
      FROM unnest(ARRAY[${sql.join(names.map((name) => sql`${name}`), sql`, `)}]::text[]) AS name
      ORDER BY key
    ) AS keys
  `);
}

export async function ingestRoutes(app: FastifyInstance) {
  app.post<{ Body: IngestRequest }>(
    "/ingest",
    { preHandler: [requirePermission("events:write"), createRateLimit("ingest")] },
    async (request, reply) => {
      const auth = request.auth;
      const { bundle_id, events: payloads } = request.body ?? ({} as Partial<IngestRequest>);

      if (!Array.isArray(payloads) || payloads.length === 0) {
        return reply.code(400).send({ error: "events array is required" });
      }

      if (payloads.length > MAX_BATCH_SIZE) {
        return reply
          .code(400)
          .send({ error: `Maximum batch size is ${MAX_BATCH_SIZE}` });
      }

      const app_id =
        auth.type === "api_key" ? auth.app_id : null;

      if (!app_id) {
        return reply
          .code(400)
          .send({ error: "API key must be scoped to an app" });
      }

      const [appRow] = await app.db
        .select({ bundle_id: apps.bundle_id, platform: apps.platform, project_id: apps.project_id })
        .from(apps)
        .where(and(eq(apps.id, app_id), isNull(apps.deleted_at)))
        .limit(1);

      if (!appRow) {
        return reply
          .code(400)
          .send({ error: "App associated with this API key no longer exists" });
      }

      const countryCode = resolveIngestCountryCode(
        request.headers["cf-ipcountry"],
        appRow.platform
      );

      if (appRow.bundle_id) {
        if (!bundle_id || typeof bundle_id !== "string") {
          return reply
            .code(400)
            .send({ error: "bundle_id is required" });
        }
        if (bundle_id !== appRow.bundle_id) {
          return reply
            .code(403)
            .send({
              error: "bundle_id does not match the app associated with this API key",
            });
        }
      }

      const errors: Array<{ index: number; message: string }> = [];
      const rows: Array<typeof events.$inferInsert> = [];
      const api_key_id = auth.type === "api_key" ? auth.key_id : null;
      const webClientKey = isWebClientKey(auth);
      const allowedEnvironments = ALLOWED_ENVIRONMENTS_FOR_PLATFORM[
        appRow.platform as keyof typeof ALLOWED_ENVIRONMENTS_FOR_PLATFORM
      ];

      for (let i = 0; i < payloads.length; i++) {
        const e = payloads[i];
        const err = validateEventPayload(e, i, { maxAgeDays: 30, webClientKey });
        if (err) {
          errors.push({ index: i, message: err });
          continue;
        }
        if (e.environment && !allowedEnvironments.includes(e.environment as any)) {
          errors.push({
            index: i,
            message: `events[${i}]: environment "${e.environment}" is not allowed for ${appRow.platform} apps (allowed: ${allowedEnvironments.join(", ")})`,
          });
          continue;
        }
        rows.push(buildEventRow(e, app_id, api_key_id, countryCode));
      }

      // Batch dedup check: collect all client_event_ids, query once
      const clientEventIds = rows
        .map((row) => row.client_event_id)
        .filter((id): id is string => !!id);

      const insertNewEvents = async (db: Pick<Db, "select" | "insert">) => {
        const existingIds = new Set<string>();
        if (clientEventIds.length > 0) {
          // Bound the dedup query to the last 48 hours so Postgres can prune
          // older partitions instead of scanning every month's index.
          const dedupHorizon = new Date(Date.now() - 48 * 60 * 60 * 1000);
          const existing = await db
            .select({ client_event_id: events.client_event_id })
            .from(events)
            .where(
              and(
                eq(events.app_id, app_id),
                inArray(events.client_event_id, clientEventIds),
                gte(events.timestamp, dedupHorizon)
              )
            );
          for (const row of existing) {
            if (row.client_event_id) existingIds.add(row.client_event_id);
          }
        }

        const claimedMap = await resolveClaimedUserIds(
          db,
          appRow.project_id,
          rows.map((row) => row.user_id)
        );

        const valid: Array<typeof events.$inferInsert> = [];
        for (const row of rows) {
          if (row.client_event_id && existingIds.has(row.client_event_id)) {
            continue;
          }
          const resolved = row.user_id ? claimedMap.get(row.user_id) : undefined;
          valid.push(resolved ? { ...row, user_id: resolved } : row);
        }

        if (valid.length > 0) await db.insert(events).values(valid);
        return { valid, claimedMap };
      };

      // Web keys only: a page that unloads while a send is in flight sends the
      // same events again, and both requests can pass the duplicate check before
      // either one inserts. The lock makes check and insert atomic per session.
      // Every other key keeps the path without a transaction or a lock, so the
      // traffic of the released SDKs does not change.
      const { valid, claimedMap } =
        webClientKey && clientEventIds.length > 0
          ? await app.db.transaction(async (tx) => {
              await lockEventSessions(tx, app_id, rows.map((row) => row.session_id));
              return insertNewEvents(tx);
            })
          : await insertNewEvents(app.db);

      if (valid.length > 0) {
        await dualWriteSpecializedEvents(app.db, valid, api_key_id, request.log);
        await upsertAppUsers(app.db, valid, appRow.project_id, app_id, appRow.platform, request.log);

        // Keep the app's shipped-languages list (drives the localization gap)
        // current from what the SDK reports. No-ops when unchanged.
        const supportedLanguages = payloads.find(
          (p) => Array.isArray(p?.supported_languages) && p.supported_languages.length > 0
        )?.supported_languages;
        await updateAppSupportedLanguages(app.db, app_id, supportedLanguages, request.log);

        // Sweep straggler events for any anon_id whose claimed_from mapping
        // we just resolved. Claim's UPDATE events catches only rows committed
        // before its statement ran — an ingest that INSERTed during the claim
        // transaction (or just after its first UPDATE) leaves rows under the
        // anon_id. The SDK's next ingest with the same anon_id (its in-flight
        // log Tasks straggling past the setUser barrier) hits this code path,
        // and the rewrite above already handles the incoming batch — this
        // sweep handles the orphaned siblings.
        if (claimedMap.size > 0) {
          const projectApps = await app.db
            .select({ id: apps.id })
            .from(apps)
            .where(and(eq(apps.project_id, appRow.project_id), isNull(apps.deleted_at)));
          const projectAppIds = projectApps.map((a) => a.id);
          for (const [anonId, realId] of claimedMap.entries()) {
            await app.db
              .update(events)
              .set({ user_id: realId })
              .where(and(
                inArray(events.app_id, projectAppIds),
                eq(events.user_id, anonId),
              ));
            await app.db
              .update(funnelEvents)
              .set({ user_id: realId })
              .where(and(
                inArray(funnelEvents.app_id, projectAppIds),
                eq(funnelEvents.user_id, anonId),
              ));
            await app.db
              .update(metricEvents)
              .set({ user_id: realId })
              .where(and(
                inArray(metricEvents.app_id, projectAppIds),
                eq(metricEvents.user_id, anonId),
              ));
          }

          // Same race, app_users flavour: an ingest whose
          // resolveClaimedUserIds ran before the claim committed re-INSERTs
          // the anon app_users row (via its awaited upsertAppUsers) right
          // after the claim renamed/deleted it — an orphan with
          // claimed_from = null. Fold it back into the real row here, the
          // same way the event sweep above handles the orphaned events.
          await mergeStragglerAnonAppUserRows(
            app.db,
            appRow.project_id,
            claimedMap,
            request.log,
          );
        }

        const insertedClientIds = valid
          .map((v) => v.client_event_id)
          .filter((id): id is string => !!id);
        if (insertedClientIds.length > 0) {
          try {
            const [{ exists }] = await app.db.execute<{ exists: boolean }>(sql`
              SELECT EXISTS (
                SELECT 1 FROM event_attachments
                WHERE app_id = ${app_id}
                  AND event_id IS NULL
                  AND event_client_id IN ${insertedClientIds}
              ) AS exists
            `);
            if (exists) {
              await app.db.execute(sql`
                UPDATE event_attachments ea
                SET event_id = e.id,
                    user_id = COALESCE(ea.user_id, e.user_id)
                FROM events e
                WHERE ea.app_id = ${app_id}
                  AND ea.event_id IS NULL
                  AND ea.event_client_id = e.client_event_id
                  AND e.app_id = ${app_id}
                  AND e.client_event_id IN ${insertedClientIds}
              `);
            }
          } catch (err) {
            request.log.error({ err }, "attachment event_id backfill failed");
          }
        }
      }

      return {
        accepted: valid.length,
        rejected: errors.length,
        ...(errors.length > 0 ? { errors } : {}),
      };
    }
  );
}
