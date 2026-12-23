// Workday Candidate Experience Service (CXS). Public per-tenant API,
// no auth:
//   POST https://<tenant>.<pod>.myworkdayjobs.com/wday/cxs/<tenant>/<site>/jobs
//   body: { appliedFacets: {}, limit: 20, offset: N, searchText: "" }
//
// Workday's URL structure encodes three pieces — tenant, data-center
// pod (wd1/wd3/wd5/…), and site id — so the slug we persist is a
// composite "tenant|pod|site" string, split back apart inside fetchJobs.
// Public posting URLs are
//   https://<tenant>.<pod>.myworkdayjobs.com[/en-US]/<site>/job/<city>/<title>_<reqId>
//
// List response: { total, jobPostings: [...] }. Each posting includes
// title, externalPath, locationsText, postedOn (relative, e.g.
// "Posted 2 Days Ago"), bulletFields[0] (the requisition id). JD text
// is NOT in the list response — only in the per-posting detail endpoint
// /wday/cxs/<tenant>/<site>/job<externalPath>. We deliberately skip
// detail fetches here, matching the SmartRecruiters convention
// (smartrecruiters.ts:14-16): Workday boards routinely run 300+
// postings and one HTTP call per posting would dominate latency and
// invite rate-limiting. AZI-31 (fit grouping) is the consumer of
// jdText and can choose its own per-role detail strategy.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  type AtsRoleList,
  AtsFetchError,
  markTruncated,
  readVendorJson,
} from "./types";

const WORKDAY_HOST_SUFFIX = ".myworkdayjobs.com";
// Workday's data-center pods. The pod sits between tenant and root and
// must round-trip through the slug so we can rebuild the API URL.
// New pods get added every couple of years; the regex tolerates any
// "wd<digits>" so we don't have to ship a new release each time.
const WORKDAY_POD_RE = /^wd\d+$/;
// Locale prefixes like /en-US/, /en/, /fr-FR/ come before the site id
// when a visitor switches language. The CXS API is locale-agnostic, so
// we strip these on parse.
const WORKDAY_LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
const SLUG_SEPARATOR = "|";

const LIST_PAGE_SIZE = 20;
// Hard cap on roles per board. Big Workday tenants (Amazon, Citi)
// publish thousands of jobs; pulling them all would be ~50+ pages and
// blow the request budget. The Roles dialog is for a single user
// tracking a single company — 300 most-recent roles is plenty.
const MAX_ROLES_PER_BOARD = 300;
// Defensive: stop after this many pages even if total says otherwise.
// MAX_ROLES / PAGE_SIZE = 15, plus headroom.
const MAX_PAGES = 20;

// Two host shapes serve the same CXS API:
//   "jobs": <tenant>.<pod>.myworkdayjobs.com/<site>              (most tenants)
//   "site": <pod>.myworkdaysite.com/recruiting/<tenant>/<site>   (tenant in the path)
// The slug stays the original three pieces for "jobs" so every slug already
// stored keeps working; "site" boards add a fourth piece, the literal
// SITE_KIND marker.
type WorkdayKind = "jobs" | "site";
type WorkdayParts = { tenant: string; pod: string; site: string; kind: WorkdayKind };

const SITE_HOST_SUFFIX = ".myworkdaysite.com";
const SITE_KIND = "site";
// Tenant and site ids are path segments we put back into URLs; keep them to
// the characters Workday actually uses so nothing odd reaches a fetch.
const WORKDAY_ID_RE = /^[A-Za-z0-9_-]+$/;

function encodeSlug(parts: WorkdayParts): string {
  const base = `${parts.tenant}${SLUG_SEPARATOR}${parts.pod}${SLUG_SEPARATOR}${parts.site}`;
  return parts.kind === "site" ? `${base}${SLUG_SEPARATOR}${SITE_KIND}` : base;
}

function decodeSlug(slug: string): WorkdayParts | null {
  const pieces = slug.split(SLUG_SEPARATOR);
  if (pieces.length !== 3 && pieces.length !== 4) return null;
  const [tenant, pod, site, marker] = pieces;
  if (!tenant || !pod || !site) return null;
  if (!WORKDAY_POD_RE.test(pod)) return null;
  if (!WORKDAY_ID_RE.test(tenant) || !WORKDAY_ID_RE.test(site)) return null;
  if (pieces.length === 4 && marker !== SITE_KIND) return null;
  return { tenant, pod, site, kind: pieces.length === 4 ? "site" : "jobs" };
}

/** https://<host> for the board, without a trailing slash. */
function origin(parts: WorkdayParts): string {
  return parts.kind === "site"
    ? `https://${parts.pod}${SITE_HOST_SUFFIX}`
    : `https://${parts.tenant}.${parts.pod}${WORKDAY_HOST_SUFFIX}`;
}

/** Public board root: postings hang off this plus their externalPath. */
function publicBase(parts: WorkdayParts): string {
  return parts.kind === "site"
    ? `${origin(parts)}/recruiting/${parts.tenant}/${parts.site}`
    : `${origin(parts)}/${parts.site}`;
}

/** CXS API root for the board (list: + "/jobs"; detail: + externalPath). */
function cxsBase(parts: WorkdayParts): string {
  return `${origin(parts)}/wday/cxs/${encodeURIComponent(parts.tenant)}/${encodeURIComponent(parts.site)}`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  let tenant: string;
  let pod: string;
  let kind: WorkdayKind;
  let i = 0;
  if (host.endsWith(WORKDAY_HOST_SUFFIX)) {
    // Hostname is <tenant>.<pod>.myworkdayjobs.com — must be exactly
    // two labels before the suffix.
    const labels = host.slice(0, -WORKDAY_HOST_SUFFIX.length).split(".");
    if (labels.length !== 2) return null;
    [tenant, pod] = labels;
    kind = "jobs";
  } else if (host.endsWith(SITE_HOST_SUFFIX)) {
    // Hostname is <pod>.myworkdaysite.com; the tenant is in the path,
    // after /recruiting/ (or after /wday/cxs/ for an API link).
    const labels = host.slice(0, -SITE_HOST_SUFFIX.length).split(".");
    if (labels.length !== 1) return null;
    pod = labels[0];
    kind = "site";
    tenant = "";
  } else {
    return null;
  }
  if (!WORKDAY_POD_RE.test(pod)) return null;

  // Optional locale prefix (/en-US/), stripped: CXS is locale-agnostic.
  if (segments[i] && WORKDAY_LOCALE_RE.test(segments[i])) i++;

  let site: string | undefined;
  if (segments[i] === "wday" && segments[i + 1] === "cxs") {
    // CXS API link: /wday/cxs/<tenant>/<site>[/jobs | /job/…]. Without this
    // branch the "jobs" parser below took the literal "wday" as the site.
    const pathTenant = segments[i + 2];
    site = segments[i + 3];
    if (!pathTenant) return null;
    if (kind === "jobs" && pathTenant.toLowerCase() !== tenant.toLowerCase()) {
      return null;
    }
    if (kind === "site") tenant = pathTenant;
    i += 4;
  } else if (kind === "site") {
    if (segments[i] !== "recruiting") return null;
    tenant = segments[i + 1] ?? "";
    site = segments[i + 2];
    i += 3;
  } else {
    site = segments[i];
    i++;
  }
  if (!tenant || !site) return null;
  if (!WORKDAY_ID_RE.test(tenant) || !WORKDAY_ID_RE.test(site)) return null;

  // Posting URL detection: the next segment is literally "job", then
  // the final segment ends in "_<reqId>" (e.g. "..._BF-REQ-3758").
  let jobId: string | null = null;
  if (segments[i] === "job" && segments.length > i + 1) {
    const last = segments[segments.length - 1];
    const match = last.match(/_([A-Za-z0-9-]+)$/);
    if (match) jobId = match[1];
  }

  return { slug: encodeSlug({ tenant, pod, site, kind }), jobId };
}

type RawWorkdayJobPosting = {
  title?: string;
  externalPath?: string;
  locationsText?: string;
  postedOn?: string;
  timeType?: string;
  bulletFields?: string[];
};

type RawWorkdayListResponse = {
  total?: number;
  jobPostings?: RawWorkdayJobPosting[];
};

// Workday's CXS API sits behind a firewall that rate-limits bursts (429) and
// sometimes refuses requests that don't look like they came from its own
// careers page. From Nov 15, 2026 the hourly refresh failed on 36 of 39
// boards with no retry and no record of why. So every CXS call now:
//   - sends the headers the careers page itself sends (origin, referer,
//     browser user agent, language), as career-ops' Workday reader does;
//   - waits between pages instead of firing up to 15 requests back to back;
//   - retries 5xx, network errors and a 429 that sends Retry-After with a
//     short backoff (a bare 429 is the firewall's block page; see below), inside a per-board time budget so one throttled tenant
//     can't eat the cron run;
//   - keeps the pages it already read when a later page still fails, marked
//     truncated so roles it didn't see aren't closed.
export const WORKDAY_INTER_PAGE_DELAY_MS = 1_000;
const RETRY_DELAYS_MS = [1_000, 3_000, 6_000];
const MAX_RETRY_AFTER_MS = 10_000;
// Total time one board may spend waiting on retries in one fetch.
export const WORKDAY_RETRY_BUDGET_MS = 15_000;
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

function workdayHeaders(parts: WorkdayParts): Record<string, string> {
  const base = publicBase(parts);
  return {
    accept: "application/json",
    "accept-language": "en-US,en;q=0.9",
    "user-agent": BROWSER_USER_AGENT,
    origin: new URL(base).origin,
    referer: `${base}/`,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status >= 500;
}

function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
  return null;
}

async function bodySnippet(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 120).replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

/**
 * POST one CXS list page, retrying transient failures within `budget`.
 * Throws AtsFetchError carrying the last status (and a body snippet in the
 * message, so the refresh log says why).
 */
async function postListPage(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  label: string,
  budget: { spentMs: number },
): Promise<RawWorkdayListResponse> {
  for (let attempt = 0; ; attempt++) {
    let res: Response | null = null;
    let networkError: string | null = null;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
      });
    } catch (e) {
      networkError = e instanceof Error ? e.message : String(e);
    }

    if (res && res.ok) return readVendorJson<RawWorkdayListResponse>(res, "workday");
    if (res && res.status === 404) {
      throw new AtsFetchError(`workday tenant or site not found: ${label}`, "workday", 404);
    }

    // A bare 429 is Workday's firewall turning us away (an HTML block page):
    // trying again within seconds only looks more like a bot, so give up and
    // let the paced cron come back hours later. A 429 that says when to come
    // back (Retry-After) is a real rate limit and is honoured.
    const firewallBlock = res !== null && res.status === 429 && retryAfterMs(res) === null;
    const retryable =
      networkError !== null || (res !== null && isRetryableStatus(res.status) && !firewallBlock);
    const wait =
      (res && retryAfterMs(res)) ?? RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    if (retryable && attempt < RETRY_DELAYS_MS.length && budget.spentMs + wait <= WORKDAY_RETRY_BUDGET_MS) {
      if (res) await bodySnippet(res); // drain before retrying
      budget.spentMs += wait;
      await sleep(wait);
      continue;
    }

    if (networkError !== null) {
      throw new AtsFetchError(
        `network error fetching workday ${label} after ${attempt + 1} tries: ${networkError}`,
        "workday",
      );
    }
    const status = res!.status;
    const snippet = await bodySnippet(res!);
    throw new AtsFetchError(
      `workday responded ${status} for ${label} after ${attempt + 1} tries${snippet ? `: ${snippet}` : ""}`,
      "workday",
      status,
    );
  }
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const parts = decodeSlug(slug);
  if (!parts) {
    throw new AtsFetchError(
      `workday slug malformed: ${slug}`,
      "workday",
    );
  }
  const { tenant, site } = parts;
  const label = `${tenant}/${site}`;
  const endpoint = `${cxsBase(parts)}/jobs`;
  const headers = workdayHeaders(parts);
  const budget = { spentMs: 0 };

  const collected: RawWorkdayJobPosting[] = [];
  let offset = 0;
  // AZI-283: set only when the board itself ran out. Stopping at our own cap
  // (or on a later page that still failed) means the result is a subset.
  let exhausted = false;
  let reportedTotal: number | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(WORKDAY_INTER_PAGE_DELAY_MS);
    let data: RawWorkdayListResponse;
    try {
      data = await postListPage(
        endpoint,
        headers,
        JSON.stringify({ appliedFacets: {}, limit: LIST_PAGE_SIZE, offset, searchText: "" }),
        label,
        budget,
      );
    } catch (e) {
      // First page failed: nothing to show, so the refresh records a failure.
      // A later page failed: keep what we read, as a partial board.
      if (page === 0 || (e instanceof AtsFetchError && e.status === 404)) throw e;
      break;
    }
    const pageRows = Array.isArray(data.jobPostings) ? data.jobPostings : [];
    collected.push(...pageRows);
    // Workday reports `total` on the first page only; later pages say 0.
    // Reading it from every page ended every board after 40 roles (two
    // pages) and called that the whole board, so roles past 40 could be
    // closed. Keep the first page's total; without one, a short page is
    // the last page.
    if (page === 0 && typeof data.total === "number" && data.total > 0) {
      reportedTotal = data.total;
    }
    offset += pageRows.length;
    const lastPage =
      pageRows.length === 0 ||
      (reportedTotal !== null ? offset >= reportedTotal : pageRows.length < LIST_PAGE_SIZE);
    if (lastPage) {
      exhausted = true;
      break;
    }
    if (collected.length >= MAX_ROLES_PER_BOARD) break;
  }

  const now = new Date();
  const roles = collected
    .slice(0, MAX_ROLES_PER_BOARD)
    .map((raw) => normalizePosting(raw, parts, now))
    .filter((p): p is AtsRole => p !== null);
  return exhausted && collected.length <= MAX_ROLES_PER_BOARD
    ? roles
    : markTruncated(roles);
}

function normalizePosting(
  raw: RawWorkdayJobPosting,
  parts: WorkdayParts,
  now: Date,
): AtsRole | null {
  // externalRoleId prefers the requisition id (bulletFields[0]) since
  // it's stable, human-readable, and what shows up in posting URLs.
  // Fall back to externalPath when the bullet is missing.
  const externalRoleId =
    raw.bulletFields?.[0]?.trim() || raw.externalPath?.trim();
  if (!externalRoleId || !raw.title) return null;

  const absoluteUrl = raw.externalPath
    ? `${publicBase(parts)}${raw.externalPath}`
    : boardUrl(encodeSlug(parts));

  return {
    externalRoleId,
    title: raw.title.trim(),
    location: raw.locationsText?.trim() || null,
    // Workday surfaces "Job Category" only in the facets aggregation,
    // not on the per-posting list row. Departments stay empty unless a
    // future detail-fetch consumer adds them.
    departments: [],
    absoluteUrl,
    jdText: "",
    postedAt: parseRelativePostedOn(raw.postedOn, now),
    // AZI-283: "N months ago" is a 30-day-granularity guess, not a date.
    ...(/month/i.test(raw.postedOn ?? "") ? { postedAtApproximate: true } : {}),
  };
}

// Workday gives a relative string ("Posted Today", "Posted 2 Days Ago",
// "Posted 30+ Days Ago", "Posted Yesterday"). Convert what we can to
// an approximate Date; return null for unbounded ranges ("30+ Days
// Ago") rather than guess.
function parseRelativePostedOn(raw: string | undefined, now: Date): Date | null {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/^posted\s+/, "").trim();
  // Defensive copy: `now` is shared across every posting in one fetch,
  // so returning it directly would alias the same mutable Date into
  // every "today" role's postedAt.
  if (s === "today") return new Date(now.getTime());
  if (s === "yesterday") return daysAgo(now, 1);
  const days = s.match(/^(\d+)\s+days?\s+ago$/);
  if (days) return daysAgo(now, Number(days[1]));
  const months = s.match(/^(\d+)\s+months?\s+ago$/);
  if (months) return daysAgo(now, Number(months[1]) * 30);
  // "30+ Days Ago" and similar — unbounded; the caller should treat
  // missing postedAt as "we don't know" rather than "30 days exactly".
  return null;
}

function daysAgo(now: Date, n: number): Date {
  return new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
}

function boardUrl(slug: string): string {
  const parts = decodeSlug(slug);
  if (!parts) {
    // Fall back to the raw slug so the caller at least gets a string;
    // an invalid slug shouldn't have been stored in the first place.
    return `https://${slug}`;
  }
  return publicBase(parts);
}

// The CXS API returns 404 for unknown tenants/sites, so verifying
// against the public HTML page is mostly defensive. Kept for symmetry
// with the other adapters.
async function verifySlugExists(slug: string): Promise<boolean | null> {
  const parts = decodeSlug(slug);
  if (!parts) return false;
  try {
    const res = await fetch(boardUrl(slug), {
      method: "HEAD",
      redirect: "manual",
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}

// Fetch a single posting's JD from the CXS detail endpoint, derived from
// the public job URL: the detail path is the public path prefixed with
// /wday/cxs/<tenant>. Called lazily by the per-job-scoring layer for just
// the handful of roles it scores — never the whole board. The JD carries
// the pay range ("$178,300.00 - $284,700.00 annually") that the list omits.
async function fetchRoleDetail(
  absoluteUrl: string,
): Promise<{ jdText: string } | null> {
  // Re-parse with our own strict parser so only real Workday hosts are ever
  // fetched, then rebuild the CXS detail URL from the parsed parts.
  const parsed = parseUrl(absoluteUrl);
  if (!parsed) return null;
  const parts = decodeSlug(parsed.slug);
  if (!parts) return null;
  let pathname: string;
  try {
    pathname = new URL(absoluteUrl).pathname;
  } catch {
    return null;
  }
  const jobIdx = pathname.indexOf("/job/");
  if (jobIdx < 0) return null;
  const cxsUrl = `${cxsBase(parts)}${pathname.slice(jobIdx)}`;
  let res: Response;
  try {
    // Hard timeout so a slow/throttled Workday detail call can't hang the
    // scoring request (these run in a bounded loop, one per scored role).
    res = await fetch(cxsUrl, {
      headers: workdayHeaders(parts),
      signal: AbortSignal.timeout(6000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let data: { jobPostingInfo?: { jobDescription?: string } };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    return null;
  }
  const jdText = stripWorkdayHtml(data.jobPostingInfo?.jobDescription ?? "");
  return jdText ? { jdText } : null;
}

function stripWorkdayHtml(html: string): string {
  if (!html) return "";
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const workdayAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["salesforce|wd12|External_Career_Site", "nvidia|wd5|NVIDIAExternalCareerSite"],
  vendor: "workday",
  displayName: "Workday",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
  fetchRoleDetail,
};
