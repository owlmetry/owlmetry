import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { createCorsDelegator } from "./cors-policy.js";
import type { CorsPolicyConfig } from "./cors-policy.js";
import { decompressPlugin } from "./middleware/decompress.js";
import { authRoutes } from "./routes/auth.js";
import { ingestRoutes } from "./routes/ingest.js";
import { feedbackIngestRoutes } from "./routes/feedback-ingest.js";
import { questionnaireIngestRoutes } from "./routes/questionnaire-ingest.js";
import { ingestAttachmentRoutes } from "./routes/ingest-attachment.js";
import { attachmentsRoutes } from "./routes/attachments.js";
import { importRoutes } from "./routes/import.js";
import { eventsRoutes } from "./routes/events.js";
import { appsRoutes } from "./routes/apps.js";
import { projectsRoutes } from "./routes/projects.js";
import { identityRoutes } from "./routes/identity.js";
import { appUsersRoutes } from "./routes/app-users.js";
import { teamsRoutes } from "./routes/teams.js";
import { invitationRoutes } from "./routes/invitations.js";
import { metricsRoutes, metricByIdRoutes, teamMetricsRoutes } from "./routes/metrics.js";
import { funnelsRoutes, funnelByIdRoutes, teamFunnelsRoutes } from "./routes/funnels.js";
import { auditLogsRoutes } from "./routes/audit-logs.js";
import { userPropertiesRoutes } from "./routes/user-properties.js";
import { attributionRoutes } from "./routes/attribution.js";
import { integrationsRoutes } from "./routes/integrations.js";
import { revenuecatRoutes } from "./routes/revenuecat.js";
import { appleSearchAdsRoutes } from "./routes/apple-search-ads.js";
import { appStoreConnectRoutes } from "./routes/app-store-connect.js";
import { jobsRoutes, jobsByIdRoutes } from "./routes/jobs.js";
import { issuesRoutes, teamIssuesRoutes } from "./routes/issues.js";
import { feedbackRoutes, teamFeedbackRoutes } from "./routes/feedback.js";
import { questionnaireRoutes, teamQuestionnaireRoutes } from "./routes/questionnaires.js";
import { reviewsRoutes, teamReviewsRoutes } from "./routes/reviews.js";
import { ratingsRoutes, teamRatingsRoutes } from "./routes/ratings.js";
import { adsRoutes, teamAdsRoutes } from "./routes/ads.js";
import { statsRoutes, teamStatsRoutes } from "./routes/stats.js";
import { notificationsRoutes } from "./routes/notifications.js";
import { devicesRoutes } from "./routes/devices.js";
import { mcpRoute } from "./mcp/index.js";

/** The HTTP surface that index.ts and the test app share, so the tests run the real plugins and routes. */
export interface HttpLayerOptions extends CorsPolicyConfig {
  jwtSecret: string;
}

/** Hides the value of a `user_id` query parameter: ids are often emails, and the request log is kept. */
function redactUrlForLog(url: string): string {
  return url.replace(/([?&]user_id=)[^&]*/g, "$1[redacted]");
}

/** Fastify's default `req` log fields, with the url redacted. */
export function serializeRequestForLog(req: FastifyRequest) {
  return {
    method: req.method,
    url: redactUrlForLog(req.url),
    version: req.headers?.["accept-version"] as string | undefined,
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/** Answers as Fastify's default 404 handler does. That one writes the raw url to the log. */
function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  request.log.info(`Route ${request.method}:${redactUrlForLog(request.url)} not found`);
  return reply.code(404).send({
    message: `Route ${request.method}:${request.url} not found`,
    error: "Not Found",
    statusCode: 404,
  });
}

export async function registerHttpPlugins(app: FastifyInstance, opts: HttpLayerOptions): Promise<void> {
  app.setNotFoundHandler(notFoundHandler);
  await app.register(decompressPlugin);
  await app.register(cookie);
  // onRequest: a preflight ends here, and later error answers keep the CORS headers.
  await app.register(cors, { hook: "onRequest", delegator: createCorsDelegator(opts) });
  await app.register(jwt, { secret: opts.jwtSecret });
}

/** Needs the decorators (db, jobRunner, ...) and registerHttpPlugins first. */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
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
  await app.register(appStoreConnectRoutes, { prefix: "/v1" });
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
}
