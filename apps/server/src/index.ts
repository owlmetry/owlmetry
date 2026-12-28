import Fastify from "fastify";
import { createDatabaseConnection } from "@owlmetry/db";
import { config } from "./config.js";
import { registerHttpPlugins, registerRoutes, serializeRequestForLog } from "./http-layer.js";
import { configureRateLimit } from "./middleware/rate-limit.js";
import { createEmailService } from "./services/email.js";
import { JobRunner } from "./services/job-runner.js";
import { registerAllJobs } from "./jobs/index.js";
import { NotificationDispatcher } from "./services/notifications/dispatcher.js";
import { inAppAdapter } from "./services/notifications/adapters/in-app.js";
import { createEmailAdapter } from "./services/notifications/adapters/email.js";
import { createMobilePushAdapter } from "./services/notifications/adapters/mobile-push.js";
import { ApnsClient } from "./utils/apns/client.js";
import type { ChannelAdapter } from "./services/notifications/types.js";

const app = Fastify({ logger: { serializers: { req: serializeRequestForLog } } });

// Rate limits
configureRateLimit({ clientIp: config.clientIp, webKeyMultiplier: config.rateLimitWebKeyMultiplier });
app.log.info(
  config.clientIp.header
    ? `client IP header: ${config.clientIp.header} (trusted peers: ${config.clientIp.trustedPeers.join(", ")})`
    : "client IP header: not configured",
);

// Database
const db = createDatabaseConnection(config.databaseUrl);

// Services
const emailService = createEmailService(config.resendApiKey, config.emailFrom);

// Job Runner
const jobRunner = new JobRunner({
  db,
  databaseUrl: config.databaseUrl,
  log: app.log,
  emailService,
  systemJobsAlertEmail: config.systemJobsAlertEmail,
});

// Notification dispatcher — drops in the mobile_push adapter only when APNS_* env
// vars are set. Two APNs clients side-by-side: each owns its own HTTP/2 session,
// adapter routes per device.environment. Same auth key works for both hosts.
const adapters: ChannelAdapter[] = [inAppAdapter, createEmailAdapter(emailService)];
const apnsClients = config.apns
  ? {
      sandbox: new ApnsClient(config.apns, "https://api.sandbox.push.apple.com"),
      production: new ApnsClient(config.apns, "https://api.push.apple.com"),
    }
  : null;
if (apnsClients && config.apns) {
  adapters.push(createMobilePushAdapter(apnsClients));
  app.log.info(`APNs configured for ${config.apns.bundleId} — per-device sandbox/production routing`);
} else {
  app.log.info("APNs not configured (APNS_KEY_P8 unset) — mobile push deliveries will be skipped");
}

const notificationDispatcher = new NotificationDispatcher({
  db,
  jobRunner,
  log: app.log,
  adapters,
});
jobRunner.setNotificationDispatcher(notificationDispatcher);

registerAllJobs(jobRunner, notificationDispatcher);

const isDev = process.env.NODE_ENV !== "production";

jobRunner.schedule({
  jobType: "partition_creation",
  cron: isDev ? "*/5 * * * *" : "0 4 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "db_pruning",
  cron: isDev ? "* * * * *" : "0 * * * *",
  enabled: () => config.maxDatabaseSizeGb > 0,
  params: () => ({ max_size_bytes: config.maxDatabaseSizeGb * 1024 * 1024 * 1024 }),
});
jobRunner.schedule({
  jobType: "retention_cleanup",
  cron: isDev ? "*/5 * * * *" : "0 2 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "soft_delete_cleanup",
  cron: isDev ? "*/5 * * * *" : "0 3 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "issue_scan",
  cron: isDev ? "*/5 * * * *" : "0 * * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "issue_notify",
  cron: isDev ? "*/5 * * * *" : "5 * * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "attachment_cleanup",
  cron: isDev ? "*/5 * * * *" : "0 5 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "app_version_sync",
  cron: isDev ? "*/5 * * * *" : "15 * * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "revenuecat_sync",
  // Daily 03:00 UTC in prod (before app_store_ratings_sync at 04:30 and
  // app_store_connect_reviews_sync at 05:30). Fans out across every project
  // with an active RevenueCat integration. Per-project failures are isolated
  // so one bad key doesn't kill the run for others. Dev runs every 30 min for
  // observability. Manual single-project triggers (`POST .../revenuecat/sync`)
  // bypass the cron via the same handler with `params.project_id` set.
  cron: isDev ? "*/30 * * * *" : "0 3 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "app_store_ratings_sync",
  // Daily 04:30 UTC in prod (between 04:00 partition_creation and 05:00
  // attachment_cleanup). Dev runs every 30 min so iteration is observable.
  cron: isDev ? "*/30 * * * *" : "30 4 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "app_store_connect_reviews_sync",
  // Daily 05:30 UTC in prod (after 05:00 attachment_cleanup, before 06:00
  // notification_cleanup). Fans out across every project with an active
  // App Store Connect integration. Dev runs every 30 min for observability.
  cron: isDev ? "*/30 * * * *" : "30 5 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "apple_ads_sync",
  // Daily 04:45 UTC in prod (after 04:30 ratings sync, before 05:30 reviews
  // sync). Fans out across every project with an active Apple Search Ads
  // integration. Per-project failures are isolated. Dev runs every 30 min
  // for observability. Manual single-project triggers (`POST .../ads/sync`)
  // bypass the cron via the same handler with `params.project_id` set.
  cron: isDev ? "*/30 * * * *" : "45 4 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "notification_cleanup",
  cron: isDev ? "*/10 * * * *" : "0 6 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "stats_aggregate_daily",
  // Daily 00:30 UTC in prod — 30 min past midnight so the previous UTC day
  // has settled past most SDK late-arrivals. Dev runs every 10 min so the
  // sparklines update quickly when seeding new data. The default no-param run
  // re-aggregates the trailing 3 days to absorb any late events.
  cron: isDev ? "*/10 * * * *" : "30 0 * * *",
  enabled: () => true,
  params: () => ({}),
});
jobRunner.schedule({
  jobType: "stats_aggregate_hourly",
  // Hourly at :05 UTC — 5 min past the hour for the same reason. Dev runs
  // every 5 min. The default no-param run re-aggregates the trailing 3 hours.
  cron: isDev ? "*/5 * * * *" : "5 * * * *",
  enabled: () => true,
  params: () => ({}),
});

// Decorators
app.decorate("db", db);
app.decorate("databaseUrl", config.databaseUrl);
app.decorate("emailService", emailService);
app.decorate("jobRunner", jobRunner);
app.decorate("notificationDispatcher", notificationDispatcher);

// Plugins and routes
await registerHttpPlugins(app, {
  jwtSecret: config.jwtSecret,
  corsOrigins: config.corsOrigins,
  browserSdkCors: config.browserSdkCors,
});
await registerRoutes(app);

// Start
try {
  await app.listen({ port: config.port, host: config.host });
  console.log(`Server running on ${config.host}:${config.port}`);
} catch (err: any) {
  if (err?.code === "EADDRINUSE") {
    console.error(`\nPort ${config.port} is already in use. Kill the existing process:\n  lsof -ti:${config.port} | xargs kill\n`);
  } else {
    app.log.error(err);
  }
  // Kill the parent process (tsx watch) so it doesn't restart in a loop
  if (process.ppid) process.kill(process.ppid, "SIGTERM");
  process.exit(1);
}

// Start scheduled jobs after server is listening
jobRunner.startSchedules().catch((err) => {
  app.log.error(err, "Failed to start job schedules");
});

// Graceful shutdown
let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;

  // Force-exit if graceful shutdown takes too long (e.g. tsx watch killing us)
  const forceTimer = setTimeout(() => process.exit(0), 3000);
  forceTimer.unref();

  await jobRunner.shutdown(2500);
  apnsClients?.sandbox.close();
  apnsClients?.production.close();
  try {
    await app.close();
  } catch {
    // Ignore close errors during shutdown
  }
  clearTimeout(forceTimer);
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
