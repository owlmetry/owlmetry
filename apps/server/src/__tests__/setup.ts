import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

const MIGRATIONS_FOLDER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);
import * as schema from "@owlmetry/db";
import { createDatabaseConnection, ensurePartitions, ensureMetricEventPartitions, ensureFunnelEventPartitions } from "@owlmetry/db";
import type { Permission, TeamRole } from "@owlmetry/shared";
import { authRoutes } from "../routes/auth.js";
import { ingestRoutes } from "../routes/ingest.js";
import { feedbackIngestRoutes } from "../routes/feedback-ingest.js";
import { questionnaireIngestRoutes } from "../routes/questionnaire-ingest.js";
import { ingestAttachmentRoutes } from "../routes/ingest-attachment.js";
import { attachmentsRoutes } from "../routes/attachments.js";
import { importRoutes } from "../routes/import.js";
import { eventsRoutes } from "../routes/events.js";
import { appsRoutes } from "../routes/apps.js";
import { projectsRoutes } from "../routes/projects.js";
import { identityRoutes } from "../routes/identity.js";
import { appUsersRoutes } from "../routes/app-users.js";
import { teamsRoutes } from "../routes/teams.js";
import { invitationRoutes } from "../routes/invitations.js";
import { metricsRoutes, metricByIdRoutes, teamMetricsRoutes } from "../routes/metrics.js";
import { funnelsRoutes, funnelByIdRoutes, teamFunnelsRoutes } from "../routes/funnels.js";
import { auditLogsRoutes } from "../routes/audit-logs.js";
import { userPropertiesRoutes } from "../routes/user-properties.js";
import { attributionRoutes } from "../routes/attribution.js";
import { integrationsRoutes } from "../routes/integrations.js";
import { revenuecatRoutes } from "../routes/revenuecat.js";
import { appleSearchAdsRoutes } from "../routes/apple-search-ads.js";
import { jobsRoutes, jobsByIdRoutes } from "../routes/jobs.js";
import { issuesRoutes, teamIssuesRoutes } from "../routes/issues.js";
import { feedbackRoutes, teamFeedbackRoutes } from "../routes/feedback.js";
import { questionnaireRoutes, teamQuestionnaireRoutes } from "../routes/questionnaires.js";
import { reviewsRoutes, teamReviewsRoutes } from "../routes/reviews.js";
import { ratingsRoutes, teamRatingsRoutes } from "../routes/ratings.js";
import { adsRoutes, teamAdsRoutes } from "../routes/ads.js";
import { statsRoutes, teamStatsRoutes } from "../routes/stats.js";
import { notificationsRoutes } from "../routes/notifications.js";
import { devicesRoutes } from "../routes/devices.js";
import { mcpRoute } from "../mcp/index.js";
import { decompressPlugin } from "../middleware/decompress.js";
import type { EmailService } from "../services/email.js";
import { JobRunner } from "../services/job-runner.js";
import type { JobContext, JobHandler } from "../services/job-runner.js";
import { NotificationDispatcher } from "../services/notifications/dispatcher.js";
import { inAppAdapter } from "../services/notifications/adapters/in-app.js";
import { createEmailAdapter } from "../services/notifications/adapters/email.js";
import { notificationDeliverHandler } from "../jobs/notification-deliver.js";
import type {
  ChannelAdapter,
  ChannelDeliveryContext,
  ChannelDeliveryResult,
  NotificationPayload,
} from "../services/notifications/types.js";
import type { NotificationType } from "@owlmetry/shared";

const TEST_DB_NAME_PREFIX = "owlmetry_test";

/**
 * Resolves the database the suite runs against. The suite deletes every row, so
 * any database whose name does not start with "owlmetry_test" is refused.
 */
export function resolveTestDbUrl(raw: string | undefined): string {
  const url = raw || `postgres://localhost:5432/${TEST_DB_NAME_PREFIX}`;
  const name = new URL(url).pathname.slice(1);
  if (!name.startsWith(TEST_DB_NAME_PREFIX)) {
    throw new Error(`Test database name must start with "${TEST_DB_NAME_PREFIX}", got "${name}"`);
  }
  return url;
}

/** Set OWLMETRY_TEST_DATABASE_URL to give a worktree its own database. Every test file must connect through this. */
export const TEST_DB_URL = resolveTestDbUrl(
  process.env.OWLMETRY_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL,
);

export const TEST_CLIENT_KEY =
  "owl_client_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const TEST_AGENT_KEY =
  "owl_agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
export const TEST_EXPIRED_KEY =
  "owl_client_cccccccccccccccccccccccccccccccccccccccccccccc";
export const TEST_BACKEND_CLIENT_KEY =
  "owl_client_dddddddddddddddddddddddddddddddddddddddddddddd";
export const TEST_ANDROID_CLIENT_KEY =
  "owl_client_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const TEST_WEB_CLIENT_KEY = "owl_client_" + "1".repeat(46);
export const TEST_IMPORT_KEY =
  "owl_import_ffffffffffffffffffffffffffffffffffffffffffffffff";
export const TEST_ANDROID_BUNDLE_ID = "com.owlmetry.test.android";
export const TEST_WEB_BUNDLE_ID = "app.owlmetry.test";
export const TEST_BUNDLE_ID = "com.owlmetry.test";
export const TEST_SESSION_ID = "00000000-0000-0000-0000-000000000001";
export const TEST_USER = {
  email: "test@owlmetry.com",
  name: "Test User",
};

export class TestEmailService implements EmailService {
  lastCode: string = "";
  lastEmail: string = "";
  lastInvitationEmail: string = "";
  lastInvitationParams: { team_name: string; invited_by_name: string; role: string; accept_url: string } | null = null;
  lastJobAlertEmail: string = "";
  lastJobAlertParams: { job_type: string; status: string; duration: string; error?: string } | null = null;

  async sendVerificationCode(email: string, code: string): Promise<void> {
    this.lastCode = code;
    this.lastEmail = email;
  }

  async sendTeamInvitation(email: string, params: { team_name: string; invited_by_name: string; role: string; accept_url: string }): Promise<void> {
    this.lastInvitationEmail = email;
    this.lastInvitationParams = params;
  }

  async sendJobAlert(email: string, params: { job_type: string; status: string; duration: string; error?: string }): Promise<void> {
    this.lastJobAlertEmail = email;
    this.lastJobAlertParams = params;
  }

  lastIssueDigestEmail: string = "";
  lastIssueDigestParams: { project_name: string; issues: Array<{ title: string; status: string; occurrence_count: number; unique_user_count: number; app_name: string }>; dashboard_url: string } | null = null;

  async sendIssueDigest(email: string, params: { project_name: string; issues: Array<{ title: string; status: string; occurrence_count: number; unique_user_count: number; app_name: string }>; dashboard_url: string }): Promise<void> {
    this.lastIssueDigestEmail = email;
    this.lastIssueDigestParams = params;
  }

  lastGenericNotificationEmail: string = "";
  lastGenericNotificationParams: { subject: string; body: string; link?: string; link_text?: string } | null = null;

  async sendGenericNotification(email: string, params: { subject: string; body: string; link?: string; link_text?: string }): Promise<void> {
    this.lastGenericNotificationEmail = email;
    this.lastGenericNotificationParams = params;
  }
}

let migrationClient: postgres.Sql | null = null;

export async function setupTestDb() {
  migrationClient = postgres(TEST_DB_URL, { max: 1 });

  // Add 'server' to api_key_type enum if it exists but doesn't have the value yet.
  // ALTER TYPE ... ADD VALUE cannot run inside a transaction, so we do it before migrate().
  // On a completely fresh DB, the enum won't exist yet — we handle that after migrate().
  const typeExistsBefore = await migrationClient`
    SELECT 1 FROM pg_type WHERE typname = 'api_key_type'
  `;
  if (typeExistsBefore.length > 0) {
    const enumCheck = await migrationClient`
      SELECT 1 FROM pg_enum WHERE enumlabel = 'server'
        AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'api_key_type')
    `;
    if (enumCheck.length === 0) {
      await migrationClient.unsafe(`ALTER TYPE api_key_type ADD VALUE 'server'`);
    }
    const importEnumCheck = await migrationClient`
      SELECT 1 FROM pg_enum WHERE enumlabel = 'import'
        AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'api_key_type')
    `;
    if (importEnumCheck.length === 0) {
      await migrationClient.unsafe(`ALTER TYPE api_key_type ADD VALUE 'import'`);
    }
  }

  // Pre-migration fixes for existing databases only (skip on fresh DB)
  if (typeExistsBefore.length > 0) {
    // Create app_platform and environment enums if not present
    const appPlatformCheck = await migrationClient`
      SELECT 1 FROM pg_type WHERE typname = 'app_platform'
    `;
    if (appPlatformCheck.length === 0) {
      await migrationClient.unsafe(`CREATE TYPE app_platform AS ENUM ('apple', 'android', 'web', 'backend')`);
    }
    const environmentCheck = await migrationClient`
      SELECT 1 FROM pg_type WHERE typname = 'environment'
    `;
    if (environmentCheck.length === 0) {
      await migrationClient.unsafe(`CREATE TYPE environment AS ENUM ('ios', 'ipados', 'macos', 'watchos', 'android', 'web', 'backend')`);
    }

    // Make bundle_id nullable if not already
    const colCheck = await migrationClient`
      SELECT is_nullable FROM information_schema.columns
      WHERE table_name = 'apps' AND column_name = 'bundle_id'
    `;
    if (colCheck.length > 0 && colCheck[0].is_nullable === 'NO') {
      await migrationClient`ALTER TABLE apps ALTER COLUMN bundle_id DROP NOT NULL`;
    }

    // Convert apps.platform from varchar to app_platform enum if needed
    const platformColCheck = await migrationClient`
      SELECT data_type FROM information_schema.columns
      WHERE table_name = 'apps' AND column_name = 'platform'
    `;
    if (platformColCheck.length > 0 && platformColCheck[0].data_type === 'character varying') {
      await migrationClient.unsafe(`
        UPDATE apps SET platform = 'apple' WHERE platform IN ('ios', 'ipados', 'macos');
        UPDATE apps SET platform = 'backend' WHERE platform = 'server';
        ALTER TABLE apps ALTER COLUMN platform TYPE app_platform USING platform::app_platform
      `);
    }
  }

  const migrationDb = drizzle(migrationClient);
  await migrate(migrationDb, {
    migrationsFolder: MIGRATIONS_FOLDER,
  });

  // After migration, ensure 'server' and 'import' exist in api_key_type
  const serverEnumCheck = await migrationClient`
    SELECT 1 FROM pg_enum WHERE enumlabel = 'server'
      AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'api_key_type')
  `;
  if (serverEnumCheck.length === 0) {
    await migrationClient.unsafe(`ALTER TYPE api_key_type ADD VALUE 'server'`);
  }
  const importEnumCheckPost = await migrationClient`
    SELECT 1 FROM pg_enum WHERE enumlabel = 'import'
      AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'api_key_type')
  `;
  if (importEnumCheckPost.length === 0) {
    await migrationClient.unsafe(`ALTER TYPE api_key_type ADD VALUE 'import'`);
  }

  // Set up partitioned events table
  const result = await migrationClient`
    SELECT relkind FROM pg_class WHERE relname = 'events'
  `;

  if (result.length > 0 && result[0].relkind !== "p") {
    await migrationClient`DROP TABLE IF EXISTS events CASCADE`;
  }

  if (result.length === 0 || result[0].relkind !== "p") {
    // Schema mirrors packages/db/src/schema.ts events table. When a column is
    // added in schema.ts + a drizzle migration, add it here too — on a fresh
    // DB the migration applies to a regular events table, and then this
    // DROP+CREATE recreates it as partitioned, so any column not listed here
    // is silently lost.
    await migrationClient.unsafe(`
      CREATE TABLE IF NOT EXISTS events (
        id UUID DEFAULT gen_random_uuid(),
        app_id UUID NOT NULL,
        client_event_id UUID,
        session_id UUID NOT NULL,
        user_id VARCHAR(255),
        api_key_id UUID,
        level log_level NOT NULL,
        source_module TEXT,
        message TEXT NOT NULL,
        screen_name VARCHAR(255),
        custom_attributes JSONB,
        environment environment,
        os_version VARCHAR(50),
        app_version VARCHAR(50),
        sdk_name VARCHAR(50),
        sdk_version VARCHAR(50),
        device_model VARCHAR(100),
        build_number VARCHAR(50),
        locale VARCHAR(20),
        preferred_language VARCHAR(35),
        country_code VARCHAR(2),
        is_dev BOOLEAN NOT NULL DEFAULT FALSE,
        "timestamp" TIMESTAMPTZ NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      ) PARTITION BY RANGE ("timestamp");
    `);
  }

  // Rename platform → environment on events table if still using old column name
  const evtColCheck = await migrationClient`
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'events' AND column_name = 'platform'
  `;
  if (evtColCheck.length > 0) {
    await migrationClient.unsafe(`
      ALTER TABLE events RENAME COLUMN platform TO environment;
      UPDATE events SET environment = 'backend' WHERE environment = 'server';
      ALTER TABLE events ALTER COLUMN environment TYPE environment USING environment::environment
    `);
  }

  // Set up partitioned metric_events table
  const meResult = await migrationClient`
    SELECT relkind FROM pg_class WHERE relname = 'metric_events'
  `;

  if (meResult.length > 0 && meResult[0].relkind !== "p") {
    await migrationClient`DROP TABLE IF EXISTS metric_events CASCADE`;
  }

  // Ensure metric_phase enum exists
  const metricPhaseCheck = await migrationClient`
    SELECT 1 FROM pg_type WHERE typname = 'metric_phase'
  `;
  if (metricPhaseCheck.length === 0) {
    await migrationClient.unsafe(`CREATE TYPE metric_phase AS ENUM ('start', 'complete', 'fail', 'cancel', 'record')`);
  }

  if (meResult.length === 0 || meResult[0].relkind !== "p") {
    // Keep column list aligned with packages/db/src/schema.ts metric_events.
    await migrationClient.unsafe(`
      CREATE TABLE IF NOT EXISTS metric_events (
        id UUID DEFAULT gen_random_uuid(),
        app_id UUID NOT NULL,
        session_id UUID NOT NULL,
        user_id VARCHAR(255),
        api_key_id UUID,
        metric_slug VARCHAR(255) NOT NULL,
        phase metric_phase NOT NULL,
        tracking_id UUID,
        duration_ms INTEGER,
        error TEXT,
        attributes JSONB,
        environment environment,
        os_version VARCHAR(50),
        app_version VARCHAR(50),
        sdk_name VARCHAR(50),
        sdk_version VARCHAR(50),
        device_model VARCHAR(100),
        build_number VARCHAR(50),
        country_code VARCHAR(2),
        is_dev BOOLEAN NOT NULL DEFAULT FALSE,
        client_event_id UUID,
        "timestamp" TIMESTAMPTZ NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      ) PARTITION BY RANGE ("timestamp");
    `);
  }

  // Remove stale log_level enum values if present
  const staleEnumCheck = await migrationClient`
    SELECT enumlabel FROM pg_enum
    WHERE enumtypid = (SELECT oid FROM pg_type WHERE typname = 'log_level')
      AND enumlabel IN ('tracking', 'attention')
  `;
  if (staleEnumCheck.length > 0) {
    for (const row of staleEnumCheck) {
      try { await migrationClient.unsafe(`UPDATE events SET level = 'info' WHERE level = '${row.enumlabel}'`); } catch {}
    }
    await migrationClient.unsafe(`ALTER TYPE log_level RENAME TO log_level_old`);
    await migrationClient.unsafe(`CREATE TYPE log_level AS ENUM ('info', 'debug', 'warn', 'error')`);
    try { await migrationClient.unsafe(`ALTER TABLE events ALTER COLUMN level TYPE log_level USING level::text::log_level`); } catch {}
    await migrationClient.unsafe(`DROP TYPE log_level_old`);
  }

  // Set up partitioned funnel_events table
  const feResult = await migrationClient`
    SELECT relkind FROM pg_class WHERE relname = 'funnel_events'
  `;

  if (feResult.length > 0 && feResult[0].relkind !== "p") {
    await migrationClient`DROP TABLE IF EXISTS funnel_events CASCADE`;
  }

  if (feResult.length === 0 || feResult[0].relkind !== "p") {
    // Keep column list aligned with packages/db/src/schema.ts funnel_events.
    await migrationClient.unsafe(`
      CREATE TABLE IF NOT EXISTS funnel_events (
        id UUID DEFAULT gen_random_uuid(),
        app_id UUID NOT NULL,
        session_id UUID NOT NULL,
        user_id VARCHAR(255),
        api_key_id UUID,
        step_name VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        screen_name VARCHAR(255),
        custom_attributes JSONB,
        environment environment,
        os_version VARCHAR(50),
        app_version VARCHAR(50),
        sdk_name VARCHAR(50),
        sdk_version VARCHAR(50),
        device_model VARCHAR(100),
        build_number VARCHAR(50),
        country_code VARCHAR(2),
        is_dev BOOLEAN NOT NULL DEFAULT FALSE,
        client_event_id UUID,
        "timestamp" TIMESTAMPTZ NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      ) PARTITION BY RANGE ("timestamp");
    `);
  }

  // Create partitions using shared utility
  await ensurePartitions(migrationClient, 1);
  await ensureMetricEventPartitions(migrationClient, 1);
  await ensureFunnelEventPartitions(migrationClient, 1);

  await migrationClient.end();
  migrationClient = null;
}

export const testEmailService = new TestEmailService();

export interface TestPushDelivery {
  userId: string;
  type: NotificationType;
  payload: NotificationPayload;
}

/** Records mobile push deliveries instead of hitting APNs. Cleared in truncateAll(). */
export const testPushDeliveries: TestPushDelivery[] = [];

export const testPushAdapter: ChannelAdapter = {
  channel: "mobile_push",
  async deliver(ctx: ChannelDeliveryContext): Promise<ChannelDeliveryResult> {
    testPushDeliveries.push({ userId: ctx.userId, type: ctx.type, payload: ctx.payload });
    return { status: "sent" };
  },
};

/** A fast test handler that completes immediately. */
export const testJobHandler: JobHandler = async (ctx, params) => {
  const delay = (params.delay_ms as number) ?? 0;
  if (delay > 0) {
    await new Promise((r) => setTimeout(r, delay));
  }
  if (params.should_fail) {
    throw new Error("Test job failed");
  }
  return { test: true };
};

export async function buildApp() {
  const app = Fastify({ logger: false });
  const db = createDatabaseConnection(TEST_DB_URL);

  const jobRunner = new JobRunner({
    db,
    databaseUrl: TEST_DB_URL,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    emailService: testEmailService as EmailService,
  });
  jobRunner.register("revenuecat_sync", testJobHandler);
  jobRunner.register("apple_ads_sync", testJobHandler);
  jobRunner.register("test_job", testJobHandler);

  const notificationDispatcher = new NotificationDispatcher({
    db,
    jobRunner,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    adapters: [inAppAdapter, createEmailAdapter(testEmailService as EmailService), testPushAdapter],
  });
  jobRunner.setNotificationDispatcher(notificationDispatcher);
  jobRunner.register("notification_deliver", notificationDeliverHandler(notificationDispatcher));

  app.decorate("db", db);
  app.decorate("databaseUrl", TEST_DB_URL);
  app.decorate("emailService", testEmailService as EmailService);
  app.decorate("jobRunner", jobRunner);
  app.decorate("notificationDispatcher", notificationDispatcher);
  await app.register(decompressPlugin);
  await app.register(cookie);
  await app.register(cors, { origin: true, credentials: true });
  await app.register(jwt, { secret: "test-secret" });

  app.get("/health", async () => ({ status: "ok" }));
  await app.register(authRoutes, { prefix: "/v1/auth" });
  await app.register(ingestRoutes, { prefix: "/v1" });
  await app.register(feedbackIngestRoutes, { prefix: "/v1" });
  await app.register(questionnaireIngestRoutes, { prefix: "/v1" });
  await app.register(ingestAttachmentRoutes, { prefix: "/v1" });
  await app.register(attachmentsRoutes, { prefix: "/v1" });
  await app.register(importRoutes, { prefix: "/v1" });
  await app.register(eventsRoutes, { prefix: "/v1" });
  await app.register(appsRoutes, { prefix: "/v1" });
  await app.register(projectsRoutes, { prefix: "/v1" });
  await app.register(identityRoutes, { prefix: "/v1" });
  await app.register(appUsersRoutes, { prefix: "/v1" });
  await app.register(teamsRoutes, { prefix: "/v1" });
  await app.register(invitationRoutes, { prefix: "/v1" });
  await app.register(metricsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(metricByIdRoutes, { prefix: "/v1" });
  await app.register(teamMetricsRoutes, { prefix: "/v1" });
  await app.register(funnelsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(funnelByIdRoutes, { prefix: "/v1" });
  await app.register(teamFunnelsRoutes, { prefix: "/v1" });
  await app.register(auditLogsRoutes, { prefix: "/v1/teams/:teamId" });
  await app.register(userPropertiesRoutes, { prefix: "/v1" });
  await app.register(attributionRoutes, { prefix: "/v1" });
  await app.register(integrationsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(revenuecatRoutes, { prefix: "/v1" });
  await app.register(appleSearchAdsRoutes, { prefix: "/v1" });
  await app.register(jobsRoutes, { prefix: "/v1/teams/:teamId" });
  await app.register(jobsByIdRoutes, { prefix: "/v1" });
  await app.register(issuesRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamIssuesRoutes, { prefix: "/v1" });
  await app.register(feedbackRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamFeedbackRoutes, { prefix: "/v1" });
  await app.register(questionnaireRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamQuestionnaireRoutes, { prefix: "/v1" });
  await app.register(reviewsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamReviewsRoutes, { prefix: "/v1" });
  await app.register(ratingsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamRatingsRoutes, { prefix: "/v1" });
  await app.register(adsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamAdsRoutes, { prefix: "/v1" });
  await app.register(statsRoutes, { prefix: "/v1/projects/:projectId" });
  await app.register(teamStatsRoutes, { prefix: "/v1" });
  await app.register(notificationsRoutes, { prefix: "/v1" });
  await app.register(devicesRoutes, { prefix: "/v1" });
  await app.register(mcpRoute);

  await app.ready();
  return app;
}

export async function truncateAll() {
  const client = postgres(TEST_DB_URL, { max: 1 });
  await client`DELETE FROM notification_deliveries`.catch(() => {});
  await client`DELETE FROM notifications`.catch(() => {});
  await client`DELETE FROM user_devices`.catch(() => {});
  testPushDeliveries.length = 0;
  await client`DELETE FROM event_attachments`.catch(() => {});
  await client`DELETE FROM feedback_comments`.catch(() => {});
  await client`DELETE FROM feedback`.catch(() => {});
  await client`DELETE FROM issue_comments`.catch(() => {});
  await client`DELETE FROM issue_occurrences`.catch(() => {});
  await client`DELETE FROM issue_fingerprints`.catch(() => {});
  await client`DELETE FROM issues`.catch(() => {});
  await client`DELETE FROM event_deletions`.catch(() => {});
  await client`DELETE FROM job_runs`.catch(() => {});
  await client`DELETE FROM project_integrations`.catch(() => {});
  await client`DELETE FROM audit_logs`;
  await client`DELETE FROM app_user_apps`;
  await client`DELETE FROM app_users`;
  await client`DELETE FROM events_daily`.catch(() => {});
  await client`DELETE FROM events_hourly`.catch(() => {});
  await client`DELETE FROM metric_events_daily`.catch(() => {});
  await client`DELETE FROM metric_events_hourly`.catch(() => {});
  await client`DELETE FROM funnel_events_daily`.catch(() => {});
  await client`DELETE FROM funnel_events_hourly`.catch(() => {});
  await client`DELETE FROM questionnaire_responses_daily`.catch(() => {});
  await client`DELETE FROM questionnaire_responses_hourly`.catch(() => {});
  await client`DELETE FROM funnel_events`;
  await client`DELETE FROM funnel_definitions`;
  await client`DELETE FROM metric_events`;
  await client`DELETE FROM metric_definitions`;
  await client`DELETE FROM events`;
  await client`DELETE FROM api_keys`;
  await client`DELETE FROM apps`;
  await client`DELETE FROM projects`;
  await client`DELETE FROM team_invitations`;
  await client`DELETE FROM team_members`;
  await client`DELETE FROM teams`;
  await client`DELETE FROM email_verification_codes`;
  await client`DELETE FROM users`;
  await client.end();
}

export async function seedTestData() {
  const client = postgres(TEST_DB_URL, { max: 1 });

  const [user] = await client`
    INSERT INTO users (email, name)
    VALUES (${TEST_USER.email}, ${TEST_USER.name})
    RETURNING id
  `;

  const [team] = await client`
    INSERT INTO teams (name, slug)
    VALUES ('Test Team', 'test-team')
    RETURNING id
  `;

  await client`
    INSERT INTO team_members (team_id, user_id, role)
    VALUES (${team.id}, ${user.id}, 'owner')
  `;

  const [project] = await client`
    INSERT INTO projects (team_id, name, slug, color)
    VALUES (${team.id}, 'Test Project', 'test-project', '#0ea5e9')
    RETURNING id
  `;

  const [app] = await client`
    INSERT INTO apps (team_id, project_id, name, platform, bundle_id)
    VALUES (${team.id}, ${project.id}, 'Test App', 'apple', ${TEST_BUNDLE_ID})
    RETURNING id
  `;

  // Client key (events:write + users:write, scoped to app)
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
    VALUES (
      ${TEST_CLIENT_KEY},
      'client',
      ${app.id},
      ${team.id},
      'Test Client Key',
      ${user.id},
      ${JSON.stringify(["events:write", "users:write"])}::jsonb
    )
  `;

  // Agent key (events:read, funnels:read, team-wide)
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
    VALUES (
      ${TEST_AGENT_KEY},
      'agent',
      ${null},
      ${team.id},
      'Test Agent Key',
      ${user.id},
      ${JSON.stringify(["events:read", "funnels:read", "apps:read", "projects:read", "metrics:read", "feedback:read", "feedback:write", "questionnaires:read", "questionnaires:write"])}::jsonb
    )
  `;

  // Separate project for backend app
  const [backendProject] = await client`
    INSERT INTO projects (team_id, name, slug, color)
    VALUES (${team.id}, 'Test Backend Project', 'test-backend-project', '#22c55e')
    RETURNING id
  `;

  // Backend app (no bundle_id, in its own project)
  const [backendApp] = await client`
    INSERT INTO apps (team_id, project_id, name, platform, bundle_id)
    VALUES (${team.id}, ${backendProject.id}, 'Test Backend App', 'backend', ${null})
    RETURNING id
  `;

  // Backend client key (events:write + users:write, scoped to backend app)
  // Both perms because the Node SDK integration suite both ingests events and
  // sets user properties — same shape as the apple TEST_CLIENT_KEY above.
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
    VALUES (
      ${TEST_BACKEND_CLIENT_KEY},
      'client',
      ${backendApp.id},
      ${team.id},
      'Test Backend Client Key',
      ${user.id},
      ${JSON.stringify(["events:write", "users:write"])}::jsonb
    )
  `;

  // Separate project for android app
  const [androidProject] = await client`
    INSERT INTO projects (team_id, name, slug, color)
    VALUES (${team.id}, 'Test Android Project', 'test-android-project', '#a855f7')
    RETURNING id
  `;

  // Android app
  const [androidApp] = await client`
    INSERT INTO apps (team_id, project_id, name, platform, bundle_id)
    VALUES (${team.id}, ${androidProject.id}, 'Test Android App', 'android', ${TEST_ANDROID_BUNDLE_ID})
    RETURNING id
  `;

  // Android client key (events:write, scoped to android app)
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
    VALUES (
      ${TEST_ANDROID_CLIENT_KEY},
      'client',
      ${androidApp.id},
      ${team.id},
      'Test Android Client Key',
      ${user.id},
      ${JSON.stringify(["events:write"])}::jsonb
    )
  `;

  // Separate project for web app
  const [webProject] = await client`
    INSERT INTO projects (team_id, name, slug, color)
    VALUES (${team.id}, 'Test Web Project', 'test-web-project', '#0ea5e9')
    RETURNING id
  `;

  // Web app
  const [webApp] = await client`
    INSERT INTO apps (team_id, project_id, name, platform, bundle_id)
    VALUES (${team.id}, ${webProject.id}, 'Test Web App', 'web', ${TEST_WEB_BUNDLE_ID})
    RETURNING id
  `;

  // Web client key (events:write + users:write, scoped to web app)
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
    VALUES (
      ${TEST_WEB_CLIENT_KEY},
      'client',
      ${webApp.id},
      ${team.id},
      'Test Web Client Key',
      ${user.id},
      ${JSON.stringify(["events:write", "users:write"])}::jsonb
    )
  `;

  // Import key (events:write + users:write, scoped to apple app)
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions)
    VALUES (
      ${TEST_IMPORT_KEY},
      'import',
      ${app.id},
      ${team.id},
      'Test Import Key',
      ${user.id},
      ${JSON.stringify(["events:write", "users:write"])}::jsonb
    )
  `;

  // Expired client key
  await client`
    INSERT INTO api_keys (secret, key_type, app_id, team_id, name, created_by, permissions, expires_at)
    VALUES (
      ${TEST_EXPIRED_KEY},
      'client',
      ${app.id},
      ${team.id},
      'Expired Key',
      ${user.id},
      ${JSON.stringify(["events:write"])}::jsonb,
      ${new Date("2020-01-01")}
    )
  `;

  await client.end();

  return {
    userId: user.id,
    teamId: team.id,
    projectId: project.id,
    appId: app.id,
    backendProjectId: backendProject.id,
    backendAppId: backendApp.id,
    androidProjectId: androidProject.id,
    androidAppId: androidApp.id,
    webProjectId: webProject.id,
    webAppId: webApp.id,
  };
}

/**
 * Direct INSERT into app_users for tests that need to seed a row without
 * going through /v1/ingest or /v1/identity/attribution. Returns the row id.
 * Defaults match the most common test shape: a real (non-anonymous) user
 * row with no claimed_from and no properties. Identity-claim tests that
 * need an anonymous row pass `{ isAnonymous: true }` explicitly.
 */
export async function insertAppUser(
  projectId: string,
  userId: string,
  opts: {
    isAnonymous?: boolean;
    properties?: Record<string, string> | null;
    claimedFrom?: string[] | null;
  } = {},
): Promise<string> {
  const { isAnonymous = false, properties = null, claimedFrom = null } = opts;
  const client = postgres(TEST_DB_URL, { max: 1 });
  try {
    const [row] = await client`
      INSERT INTO app_users (project_id, user_id, is_anonymous, claimed_from, properties)
      VALUES (
        ${projectId},
        ${userId},
        ${isAnonymous},
        ${claimedFrom === null ? null : client.json(claimedFrom)},
        ${properties === null ? null : client.json(properties)}
      )
      RETURNING id
    `;
    return row.id as string;
  } finally {
    await client.end();
  }
}

/**
 * Creates a user via the send-code/verify-code flow and returns token + user info.
 */
export async function createUserAndGetToken(
  app: FastifyInstance,
  email: string,
  name?: string,
): Promise<{ token: string; user: any; teams: any[]; userId: string; teamId: string }> {
  // Send code
  await app.inject({
    method: "POST",
    url: "/v1/auth/send-code",
    payload: { email },
  });

  const code = testEmailService.lastCode;

  // Verify code
  const res = await app.inject({
    method: "POST",
    url: "/v1/auth/verify-code",
    payload: { email, code },
  });

  const body = res.json();

  // Optionally update name if provided and different
  if (name && body.user.name !== name) {
    await app.inject({
      method: "PATCH",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${body.token}` },
      payload: { name },
    });
  }

  return {
    token: body.token,
    user: body.user,
    teams: body.teams,
    userId: body.user.id,
    teamId: body.teams[0].id,
  };
}

/**
 * Logs in the seeded test user and returns the JWT token and the user's first team ID.
 */
export async function getTokenAndTeamId(app: FastifyInstance) {
  // Send code for existing test user
  await app.inject({
    method: "POST",
    url: "/v1/auth/send-code",
    payload: { email: TEST_USER.email },
  });

  const code = testEmailService.lastCode;

  const res = await app.inject({
    method: "POST",
    url: "/v1/auth/verify-code",
    payload: { email: TEST_USER.email, code },
  });

  const body = res.json();
  return { token: body.token, teamId: body.teams[0].id };
}

/**
 * Shorthand — returns just the JWT token.
 */
export async function getToken(app: FastifyInstance) {
  const { token } = await getTokenAndTeamId(app);
  return token;
}

/**
 * Creates an agent API key with the given permissions and returns the full key string.
 */
export async function createAgentKey(
  app: FastifyInstance,
  token: string,
  teamId: string,
  permissions: Permission[]
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/v1/auth/keys",
    headers: { authorization: `Bearer ${token}` },
    payload: { name: "Custom Agent Key", key_type: "agent", team_id: teamId, permissions },
  });
  return res.json().api_key.secret;
}

/**
 * Directly inserts a team member via DB (bypasses invitation flow).
 * Useful for tests that need members without going through email invitations.
 */
export async function addTeamMember(
  teamId: string,
  userId: string,
  role: TeamRole = "member"
): Promise<void> {
  const client = postgres(TEST_DB_URL, { max: 1 });
  await client`
    INSERT INTO team_members (team_id, user_id, role)
    VALUES (${teamId}, ${userId}, ${role})
  `;
  await client.end();
}

export interface IntegrationRow {
  id: string;
  config: Record<string, unknown>;
  enabled: boolean;
  deleted_at: Date | null;
}

/**
 * Minimal JobContext for tests that drive a job handler directly without the
 * full JobRunner. Each call gets its own postgres connection so concurrent
 * tests don't share a `client`.
 */
export function makeJobContext(): JobContext {
  return {
    runId: "test-run",
    db: createDatabaseConnection(TEST_DB_URL),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    isCancelled: () => false,
    updateProgress: async () => {},
    createClient: () => postgres(TEST_DB_URL, { max: 1 }),
  };
}

/**
 * Raw integration lookup for tests that need to inspect `config`, `enabled`,
 * or soft-delete state directly — e.g. asserting that server-managed keys
 * were generated/redacted/rotated correctly, bypassing the API's redaction.
 */
export async function readIntegration(
  projectId: string,
  provider: string,
): Promise<IntegrationRow | null> {
  const client = postgres(TEST_DB_URL, { max: 1 });
  const [row] = await client`
    SELECT id, config, enabled, deleted_at FROM project_integrations
    WHERE project_id = ${projectId} AND provider = ${provider}
  `;
  await client.end();
  return (row as IntegrationRow | undefined) ?? null;
}
