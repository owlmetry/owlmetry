import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import postgres from "postgres";
import { issueScanHandler } from "../jobs/issue-scan.js";
import {
  buildApp,
  truncateAll,
  seedTestData,
  getTokenAndTeamId,
  makeJobContext,
  TEST_CLIENT_KEY,
  TEST_SESSION_ID,
  TEST_BUNDLE_ID,
  TEST_DB_URL,
} from "./setup.js";

let app: FastifyInstance;
let dbClient: postgres.Sql;
let teamId: string;
let projectId: string;
let appId: string;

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
  // Pin to the apple app — its bundle_id is what ingestErrors routes through.
  // Without this, "first project/app" is heap-order-dependent across the
  // three projects seedTestData creates, and the regression tests below
  // would seed issue_fingerprints against the wrong app_id.
  const [appRow] = await dbClient`
    SELECT id, project_id FROM apps WHERE bundle_id = ${TEST_BUNDLE_ID}
  `;
  appId = appRow.id;
  projectId = appRow.project_id;
});

async function ingestErrors(events: Array<{
  message: string;
  session_id?: string;
  is_dev?: boolean;
  app_version?: string;
  source_module?: string;
}>) {
  const res = await app.inject({
    method: "POST",
    url: "/v1/ingest",
    headers: { Authorization: `Bearer ${TEST_CLIENT_KEY}` },
    payload: {
      bundle_id: TEST_BUNDLE_ID,
      events: events.map((e) => ({
        level: "error",
        session_id: e.session_id ?? TEST_SESSION_ID,
        ...e,
      })),
    },
  });
  expect(res.statusCode).toBe(200);
}

describe("issue_scan → issue.new dispatch", () => {
  it("enqueues exactly one issue.new notification per team for prod errors", async () => {
    await ingestErrors([{ message: "TypeError: oops in handleClick" }]);

    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_created).toBe(1);
    expect(result.issue_new_notifications_sent).toBe(1);

    const inbox = await dbClient`
      SELECT user_id, type, team_id, title, body, data FROM notifications
      WHERE type = 'issue.new' ORDER BY created_at DESC
    `;
    expect(inbox).toHaveLength(1);
    expect(inbox[0].team_id).toBe(teamId);
    expect(inbox[0].title).toBe("1 new issue in Test App");
    const data = inbox[0].data as { counts: { new: number; regressed: number } };
    expect(data.counts).toEqual({ new: 1, regressed: 0 });
  });

  it("does not push for dev-only errors", async () => {
    await ingestErrors([{ message: "Dev-only crash", is_dev: true }]);

    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_created).toBe(1);
    expect(result.issue_new_notifications_sent).toBe(0);

    const inbox = await dbClient`SELECT id FROM notifications WHERE type = 'issue.new'`;
    expect(inbox).toHaveLength(0);
  });

  it("does not dispatch when scan creates zero issues", async () => {
    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_created).toBe(0);
    expect(result.issue_new_notifications_sent).toBe(0);

    const inbox = await dbClient`SELECT id FROM notifications WHERE type = 'issue.new'`;
    expect(inbox).toHaveLength(0);
  });

  it("titles a regression as '1 regressed' with no new issues", async () => {
    // Seed a resolved issue at version 1.0.0, then ingest a 1.1.0 error matching it.
    const [resolved] = await dbClient<{ id: string }[]>`
      INSERT INTO issues (app_id, project_id, status, title, source_module, is_dev, resolved_at_version, first_seen_at, last_seen_at)
      VALUES (${appId}, ${projectId}, 'resolved', 'Old bug returns', 'OldModule', false, '1.0.0', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days')
      RETURNING id
    `;
    const fingerprint = await import("@owlmetry/shared").then((m) =>
      m.generateIssueFingerprint("Old bug returns", "OldModule")
    );
    await dbClient`
      INSERT INTO issue_fingerprints (fingerprint, app_id, is_dev, issue_id)
      VALUES (${fingerprint}, ${appId}, false, ${resolved.id})
    `;
    await ingestErrors([{ message: "Old bug returns", source_module: "OldModule", app_version: "1.1.0" }]);

    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_regressed).toBe(1);
    expect(result.issue_new_notifications_sent).toBe(1);

    const [notif] = await dbClient`
      SELECT title, data FROM notifications WHERE type = 'issue.new'
    `;
    expect(notif.title).toBe("1 regressed in Test App");
    const data = notif.data as { counts: { new: number; regressed: number } };
    expect(data.counts).toEqual({ new: 0, regressed: 1 });
  });

  it("auto-reverts a snoozed prod issue to new and emits issue.new on next occurrence", async () => {
    const [snoozed] = await dbClient<{ id: string }[]>`
      INSERT INTO issues (app_id, project_id, status, title, source_module, is_dev, snoozed_at, first_seen_at, last_seen_at)
      VALUES (${appId}, ${projectId}, 'snoozed', 'Maybe a one-off', 'FlakyMod', false, NOW() - INTERVAL '1 day', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days')
      RETURNING id
    `;
    const fingerprint = await import("@owlmetry/shared").then((m) =>
      m.generateIssueFingerprint("Maybe a one-off", "FlakyMod")
    );
    await dbClient`
      INSERT INTO issue_fingerprints (fingerprint, app_id, is_dev, issue_id)
      VALUES (${fingerprint}, ${appId}, false, ${snoozed.id})
    `;
    await ingestErrors([{ message: "Maybe a one-off", source_module: "FlakyMod" }]);

    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_unsnoozed).toBe(1);
    expect(result.issues_created).toBe(0);
    expect(result.issue_new_notifications_sent).toBe(1);

    const [refreshed] = await dbClient<{ status: string; snoozed_at: Date | null }[]>`
      SELECT status, snoozed_at FROM issues WHERE id = ${snoozed.id}
    `;
    expect(refreshed.status).toBe("new");
    expect(refreshed.snoozed_at).toBeNull();

    const [notif] = await dbClient`
      SELECT title, body, data FROM notifications WHERE type = 'issue.new'
    `;
    expect(notif.title).toBe("1 new issue in Test App");
    expect(notif.body).toContain("🆕 Maybe a one-off");
    const data = notif.data as { counts: { new: number; regressed: number } };
    expect(data.counts).toEqual({ new: 1, regressed: 0 });
  });

  it("does not unsnooze dev-only issues into the team push", async () => {
    const [snoozed] = await dbClient<{ id: string }[]>`
      INSERT INTO issues (app_id, project_id, status, title, source_module, is_dev, snoozed_at, first_seen_at, last_seen_at)
      VALUES (${appId}, ${projectId}, 'snoozed', 'Dev flake', 'DevMod', true, NOW(), NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day')
      RETURNING id
    `;
    const fingerprint = await import("@owlmetry/shared").then((m) =>
      m.generateIssueFingerprint("Dev flake", "DevMod")
    );
    await dbClient`
      INSERT INTO issue_fingerprints (fingerprint, app_id, is_dev, issue_id)
      VALUES (${fingerprint}, ${appId}, true, ${snoozed.id})
    `;
    await ingestErrors([{ message: "Dev flake", source_module: "DevMod", is_dev: true }]);

    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_unsnoozed).toBe(1);
    expect(result.issue_new_notifications_sent).toBe(0);

    const [refreshed] = await dbClient<{ status: string }[]>`
      SELECT status FROM issues WHERE id = ${snoozed.id}
    `;
    expect(refreshed.status).toBe("new");

    const inbox = await dbClient`SELECT id FROM notifications WHERE type = 'issue.new'`;
    expect(inbox).toHaveLength(0);
  });

  it("combines new + regressed into one notification with both counts", async () => {
    // Resolved issue (will regress)
    const [resolved] = await dbClient<{ id: string }[]>`
      INSERT INTO issues (app_id, project_id, status, title, source_module, is_dev, resolved_at_version, first_seen_at, last_seen_at)
      VALUES (${appId}, ${projectId}, 'resolved', 'Re-emerged', 'OldMod', false, '1.0.0', NOW() - INTERVAL '7 days', NOW() - INTERVAL '7 days')
      RETURNING id
    `;
    const fingerprint = await import("@owlmetry/shared").then((m) =>
      m.generateIssueFingerprint("Re-emerged", "OldMod")
    );
    await dbClient`
      INSERT INTO issue_fingerprints (fingerprint, app_id, is_dev, issue_id)
      VALUES (${fingerprint}, ${appId}, false, ${resolved.id})
    `;

    await ingestErrors([
      { message: "Re-emerged", source_module: "OldMod", app_version: "1.1.0", session_id: "00000000-0000-0000-0000-aaa000000001" },
      { message: "Brand new bug", source_module: "NewMod", session_id: "00000000-0000-0000-0000-aaa000000002" },
    ]);

    const handler = issueScanHandler(app.notificationDispatcher);
    const result = await handler(makeJobContext(), {});
    expect(result.issues_created).toBe(1);
    expect(result.issues_regressed).toBe(1);
    expect(result.issue_new_notifications_sent).toBe(1);

    const [notif] = await dbClient`
      SELECT title, body, data FROM notifications WHERE type = 'issue.new'
    `;
    expect(notif.title).toBe("1 new issue, 1 regressed in Test App");
    expect(notif.body).toContain("🆕 Brand new bug");
    expect(notif.body).toContain("🔄 Re-emerged");
  });
});
