// Workday pacing. Workday's firewall refused 15 of 16 boards on the night of
// Dec 6-7, 2026, when the hourly refresh fetched them in a burst alongside
// every other vendor. So Workday boards leave the hourly batch and get their
// own cron: every few minutes it refreshes at most ONE Workday board, the
// stalest one due, and only if no Workday board was fetched in the last few
// minutes (a user's manual refresh counts too). Each board comes due twice a
// day. Pure so it can be tested without a database.

export const WORKDAY_VENDOR = "workday";
// A board is due again this long after its last attempt (ok or failed).
export const WORKDAY_STALE_MS = 12 * 60 * 60 * 1000;
// No two Workday fetches closer together than this, across all tenants.
export const WORKDAY_MIN_GAP_MS = 4 * 60 * 1000;

export type WorkdayBoardState = {
  slug: string;
  // Last attempt of any outcome; null when the board has never been fetched.
  lastFetchedAt: Date | null;
};

/**
 * Pick the one Workday board to refresh now, or null to sit this run out:
 * nothing is due, or another Workday fetch happened too recently.
 */
export function nextWorkdayBoard(
  boards: WorkdayBoardState[],
  now: Date,
): WorkdayBoardState | null {
  const t = now.getTime();
  const lastAny = boards.reduce<number | null>((max, b) => {
    if (!b.lastFetchedAt) return max;
    const v = b.lastFetchedAt.getTime();
    return max === null || v > max ? v : max;
  }, null);
  if (lastAny !== null && t - lastAny < WORKDAY_MIN_GAP_MS) return null;

  let pick: WorkdayBoardState | null = null;
  for (const b of boards) {
    if (b.lastFetchedAt && t - b.lastFetchedAt.getTime() < WORKDAY_STALE_MS) continue;
    if (!pick) {
      pick = b;
      continue;
    }
    // Never-fetched first, then stalest; slug breaks ties so runs are stable.
    const a = pick.lastFetchedAt?.getTime() ?? -Infinity;
    const c = b.lastFetchedAt?.getTime() ?? -Infinity;
    if (c < a || (c === a && b.slug < pick.slug)) pick = b;
  }
  return pick;
}
