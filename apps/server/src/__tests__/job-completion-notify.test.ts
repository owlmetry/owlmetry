import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import {
  buildApp,
  truncateAll,
  seedTestData,
  getTokenAndTeamId,
  createUserAndGetToken,
  addTeamMember,
  TEST_DB_URL,
  TestEmailService,
} from "./setup.js";
import { createDatabaseConnection } from "@owlmetry/db";
import { JobRunner, type JobHandler } from "../services/job-runner.js";

let app: FastifyInstance;
let dbClient: postgres.Sql;
let teamId: string;
let ownerUserId: string;

beforeAll(async () => {
  app = await buildApp();
  dbClient = postgres(TEST_DB_URL, { max: 1 });
});

afterAll(async () => {
  await dbClient.end();
  await app.close();
});

beforeEach(async () => {
  await truncateAll();
  await seedTestData();
  const result = await getTokenAndTeamId(app);
  teamId = result.teamId;
  const [owner] = await dbClient`SELECT id FROM users WHERE email = 'test@owlmetry.com'`;
  ownerUserId = owner.id;
});

describe("job completion notification", () => {
  it("manual job with notify=true sends inbox row only to the triggering user", async () => {
    const u2 = await createUserAndGetToken(app, "other@owlmetry.com");
    await addTeamMember(teamId, u2.userId, "member");

    await app.jobRunner.trigger("test_job", {
      triggeredBy: `manual:user:${ownerUserId}`,
      teamId,
      notify: true,
    });

    // Wait for job execution + dispatcher fan-out.
    await new Promise((r) => setTimeout(r, 200));

    const inbox = await dbClient`
      SELECT user_id, type FROM notifications WHERE type = 'job.completed'
    `;
    expect(inbox).toHaveLength(1);
    expect(inbox[0].user_id).toBe(ownerUserId);
  });

  it("manual job with notify=false does not create a notification", async () => {
    await app.jobRunner.trigger("test_job", {
      triggeredBy: `manual:user:${ownerUserId}`,
      teamId,
      notify: false,
    });
    await new Promise((r) => setTimeout(r, 200));
    const inbox = await dbClient`SELECT id FROM notifications WHERE type = 'job.completed'`;
    expect(inbox).toHaveLength(0);
  });
});

describe("system job alert email", () => {
  const ALERT_EMAIL = "ops@owlmetry.com";

  async function runSystemJob(handler: JobHandler): Promise<TestEmailService> {
    const emailService = new TestEmailService();
    const runner = new JobRunner({
      db: createDatabaseConnection(TEST_DB_URL),
      databaseUrl: TEST_DB_URL,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      emailService,
      systemJobsAlertEmail: ALERT_EMAIL,
    });
    // Must be a real system-scoped type: the alert path keys on JOB_TYPE_META.
    runner.register("revenuecat_sync", handler);
    await runner.trigger("revenuecat_sync", { triggeredBy: "schedule" });
    await new Promise((r) => setTimeout(r, 200));
    return emailService;
  }

  it("emails when a completed run carries _alert, even if it is also _silent", async () => {
    const email = await runSystemJob(async () => ({ _silent: true, _alert: "Project x matched nothing" }));
    expect(email.lastJobAlertEmail).toBe(ALERT_EMAIL);
    expect(email.lastJobAlertParams).toMatchObject({
      status: "completed with warnings",
      error: "Project x matched nothing",
    });
    const [run] = await dbClient`SELECT status FROM job_runs WHERE job_type = 'revenuecat_sync'`;
    expect(run.status).toBe("completed");
  });

  it("does not email for a routine completed run", async () => {
    const email = await runSystemJob(async () => ({ synced: 3 }));
    expect(email.lastJobAlertEmail).toBe("");
  });

  it("still emails when a run fails", async () => {
    const email = await runSystemJob(async () => {
      throw new Error("boom");
    });
    expect(email.lastJobAlertParams).toMatchObject({ status: "failed", error: "boom" });
  });
});
