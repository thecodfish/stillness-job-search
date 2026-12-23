// Shared types for all ATS adapters. The adapter interface intentionally
// stays narrow: parse a URL, fetch jobs from a slug, format the canonical
// board URL. Anything vendor-specific (response shapes, HTML stripping,
// pagination quirks) lives inside the adapter implementation.

export type AtsRole = {
  externalRoleId: string;
  title: string;
  location: string | null;
  departments: string[];
  absoluteUrl: string;
  jdText: string;
  postedAt: Date | null;
  // AZI-83 Phase 4: human-readable compensation when the vendor exposes it
  // structurally (e.g. Ashby's compensationTierSummary, Lever's salaryRange).
  // Optional — adapters that don't surface it leave it undefined, and the
  // cache layer falls back to extracting comp from the JD text.
  compensation?: string | null;
  // AZI-283: true when `postedAt` is not the vendor's original publish date
  // (Greenhouse falling back to `updated_at`, which resets on every edit;
  // Workday's "N months ago"). The cache still stores it as `posted_at` for
  // display and sorting, but never lets it into `first_posted_at`, which the
  // posting-legitimacy signals treat as the vendor's word.
  postedAtApproximate?: boolean;
};

/**
 * AZI-283: a fetch result that may carry `truncated: true` when the adapter
 * stopped at its own page/role cap before the board ran out. A truncated list
 * is NOT the board's live set, so reconciliation must not close roles that
 * are merely missing from it (doing so made the oldest live roles of big
 * Workday boards flap closed/reopened). Adapters return a plain array in the
 * common case; `markTruncated` tags it without changing its shape.
 */
export type AtsRoleList = AtsRole[] & { readonly truncated?: true };

export function markTruncated(roles: AtsRole[]): AtsRoleList {
  return Object.assign(roles, { truncated: true as const });
}

export function isTruncated(roles: readonly AtsRole[]): boolean {
  return (roles as AtsRoleList).truncated === true;
}

export type AtsUrlParts = {
  slug: string;
  // Some vendors put a job id in the URL path (Greenhouse: /<slug>/jobs/<id>;
  // Lever: /<slug>/<posting-id>). The add-by-URL flow uses this to focus the
  // pasted role inside the dialog.
  jobId: string | null;
};

export interface AtsAdapter {
  /**
   * Canonical vendor id. Persisted to `companies.ats_vendor`, so it must
   * never change once shipped. All lowercase, no separators (e.g.
   * `"greenhouse"`, `"lever"`, `"smartrecruiters"`).
   */
  vendor: string;

  /** Human-readable label for UI: "Greenhouse", "Lever", "Ashby". */
  displayName: string;

  /**
   * Parse a vendor URL into slug + optional job id. Returns null if the
   * URL doesn't belong to this vendor — the registry's `detectAtsVendor`
   * relies on this to route URLs to the right adapter.
   */
  parseUrl(raw: string): AtsUrlParts | null;

  /**
   * Hit the vendor's public job-board API for `slug` and return
   * normalized roles. Throws `AtsFetchError` on transport / non-2xx;
   * returns `[]` when the board exists but has zero open postings.
   * The caller is responsible for caching. If the adapter stops at its own
   * cap before the board is exhausted, it must `markTruncated` the result.
   */
  fetchJobs(slug: string): Promise<AtsRoleList>;

  /** Canonical public board URL for a slug. Stored in `companies.ats_url`. */
  boardUrl(slug: string): string;

  /**
   * AZI-297: two known-live boards the nightly reader check fetches. A
   * vendor is flagged when both come back broken (error, no roles, or roles
   * missing a title or link); two so one company closing its board doesn't
   * raise an alarm. Required, so a reader can't ship without them. Pick
   * large, long-lived boards on different tenants.
   */
  checkBoards: readonly [string, string];

  /**
   * Optional: fetch a single role's full detail (JD text) from its public
   * URL. For vendors whose list endpoint omits the JD to save rate-limit
   * budget (Workday, SmartRecruiters, Gem), the per-job-scoring layer calls
   * this lazily for just the handful of roles it's about to score — never
   * the whole board. Returns null on any failure; the caller falls back to
   * inference for that role.
   */
  fetchRoleDetail?(absoluteUrl: string): Promise<{ jdText: string } | null>;

  /**
   * Optional: confirm whether a public board exists for `slug` by
   * hitting the HTML page (HEAD). Used by the route as a tiebreaker
   * when `fetchJobs` returns zero results — for some vendors (Lever)
   * the JSON API returns `200 []` for an unknown slug, which is
   * indistinguishable from a real customer with zero open postings.
   * The HTML page properly 404s for non-customers.
   *
   * Returns true if the page exists (any 2xx/3xx), false if the
   * vendor says it doesn't (404), null if we can't tell (network
   * error, unexpected status). Implementations should be cheap —
   * HEAD with `redirect: "manual"`.
   */
  verifySlugExists?(slug: string): Promise<boolean | null>;
}

/**
 * Thrown by adapters when a vendor API call fails. `status` mirrors HTTP
 * semantics (404 = unknown slug, others = transport/5xx).
 */
export class AtsFetchError extends Error {
  constructor(
    message: string,
    readonly vendor: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AtsFetchError";
  }
}

// HTTP statuses that mean "this slug/tenant will never resolve" — safe for
// the roles route to demote the company off its vendor (clear ats_url/vendor/
// slug). 400 (malformed request), 404 (vendor confirms unknown site), 410
// (board removed), 422 (Workday's response for a non-existent
// *.myworkdayjobs.com tenant — distinct from 404, which it returns for a real
// tenant with a bad site). Deliberately excludes 401/403 (could be a
// transient bot-block) and 408/429/5xx (rate-limit / server errors that
// recover), so a momentarily flaky board is never permanently discarded.
const DEAD_SLUG_STATUSES = new Set([400, 404, 410, 422]);

export function isDeadSlugStatus(status: number | undefined): boolean {
  return status !== undefined && DEAD_SLUG_STATUSES.has(status);
}

/**
 * Parse a JSON response body, re-throwing any parse error as
 * AtsFetchError so adapter error contracts hold. A 200-status HTML
 * error page (rare, but seen at CDNs and intermediaries) would
 * otherwise let `SyntaxError` escape unwrapped — callers expecting
 * only `AtsFetchError` would crash.
 *
 * The caller is responsible for the status/network checks; this is
 * just the safe-parse step that every adapter needs after a 2xx.
 */
export async function readVendorJson<T>(
  res: Response,
  vendor: string,
): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (e) {
    throw new AtsFetchError(
      `invalid JSON from ${vendor}: ${e instanceof Error ? e.message : String(e)}`,
      vendor,
      res.status,
    );
  }
}
