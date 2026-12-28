import { expect, vi } from "vitest";
import postgres from "postgres";
import { TEST_DB_URL } from "./setup.js";

/**
 * Runs `request` while another transaction holds the uncommitted writes of
 * `hold`, then commits once the request waits for them. The request's own reads
 * miss those rows, so its INSERT takes the ON CONFLICT branch.
 */
export async function raceAgainst<T>(
  hold: (tx: postgres.Sql) => Promise<unknown>,
  request: () => PromiseLike<T>,
): Promise<T> {
  // One connection, so BEGIN and COMMIT frame every query of `hold`.
  const holder = postgres(TEST_DB_URL, { max: 1 });
  const observer = postgres(TEST_DB_URL, { max: 1 });
  try {
    await holder`BEGIN`;
    await hold(holder);
    const response = Promise.resolve(request());
    await vi.waitFor(async () => {
      const waiting = await observer`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
      expect(waiting).toHaveLength(1);
    }, { timeout: 5000 });
    await holder`COMMIT`;
    return await response;
  } finally {
    await holder.end();
    await observer.end();
  }
}
