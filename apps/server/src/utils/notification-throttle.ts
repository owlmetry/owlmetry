/**
 * Caps the team notifications that a public web client key can cause. Only the
 * notification is skipped; the feedback or the response is always stored.
 */
export const WEB_INGEST_NOTIFICATION_LIMIT_PER_HOUR = 20;

const WINDOW_MS = 60 * 60 * 1000;

/** `<app>:<type>` -> epoch ms of the notifications sent in the last hour, oldest first. */
const sentAt = new Map<string, number[]>();

/** Sliding one-hour window per (app, type), in memory. False = skip the notification. */
export function allowIngestNotification(
  appId: string,
  type: "feedback.new" | "questionnaire.response_new",
  now: number = Date.now(),
): boolean {
  const key = `${appId}:${type}`;
  const recent = (sentAt.get(key) ?? []).filter((time) => now - time < WINDOW_MS);
  const allowed = recent.length < WEB_INGEST_NOTIFICATION_LIMIT_PER_HOUR;
  if (allowed) recent.push(now);
  sentAt.set(key, recent);
  return allowed;
}

/** Test helper: forget every notification counted so far. */
export function resetIngestNotificationThrottle(): void {
  sentAt.clear();
}
