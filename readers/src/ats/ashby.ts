// Ashby public Job Posting API. Public per-company endpoint, no auth:
//   GET https://api.ashbyhq.com/posting-api/job-board/<slug>?includeCompensation=true
//
// Public board URLs live at https://jobs.ashbyhq.com/<slug> with posting
// pages at https://jobs.ashbyhq.com/<slug>/<jobId>. The API returns
// `{ apiVersion, jobs: [...] }`; each job has both `descriptionPlain`
// and `descriptionHtml`, so we use the plain text and skip an HTML
// strip pass. We honor `isListed` — Ashby uses it to gate jobs from
// the public board even when they're in the system.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  readVendorJson,
} from "./types";

const ASHBY_JOB_BOARD_HOSTS = new Set(["jobs.ashbyhq.com"]);

function parseUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!ASHBY_JOB_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  // /<slug> (board) or /<slug>/<jobId> (posting). Job ids are typically
  // UUIDs but we don't validate the shape.
  const jobId = segments.length >= 2 ? segments[1] : null;
  return { slug, jobId };
}

type RawAshbyPosting = {
  id?: string;
  title?: string;
  location?: string;
  secondaryLocations?: Array<{ location?: string } | string>;
  department?: string;
  team?: string;
  isListed?: boolean;
  isRemote?: boolean;
  workplaceType?: string;
  descriptionHtml?: string;
  descriptionPlain?: string;
  publishedAt?: string;
  jobUrl?: string;
  applyUrl?: string;
  // Present when the board enables comp display (we request
  // ?includeCompensation=true). `compensationTierSummary` is the
  // human-readable string, e.g. "$200K – $1M • Offers Equity".
  compensation?: {
    compensationTierSummary?: string | null;
    scrapeableCompensationSalarySummary?: string | null;
  } | null;
};

type RawAshbyResponse = {
  apiVersion?: string;
  jobs?: RawAshbyPosting[];
};

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching ashby slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "ashby",
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`ashby slug not found: ${slug}`, "ashby", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `ashby responded ${res.status} for slug ${slug}`,
      "ashby",
      res.status,
    );
  }
  const data = await readVendorJson<RawAshbyResponse>(res, "ashby");
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  return jobs
    .filter((j) => j.isListed !== false) // honor Ashby's public-board gate
    .map(normalizePosting)
    .filter((p): p is AtsRole => p !== null);
}

function normalizePosting(raw: RawAshbyPosting): AtsRole | null {
  if (!raw.id || !raw.title) return null;
  // Ashby splits department + team; surface both, deduped (same pattern
  // as the Lever adapter so the dialog row layout is consistent).
  const departments = Array.from(
    new Set(
      [raw.department, raw.team]
        .filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  );
  // Apply URL is the primary action; jobUrl is the marketing page.
  // Either works as the canonical link — prefer jobUrl since it's
  // crawlable and matches what the user would paste.
  const absoluteUrl = raw.jobUrl ?? raw.applyUrl ?? null;
  if (!absoluteUrl) return null;
  // Plain text first; fall back to HTML strip when plain is missing.
  const jdText =
    (raw.descriptionPlain?.trim() ?? "") || stripBasicHtml(raw.descriptionHtml ?? "");
  const postedAt = raw.publishedAt ? parseDate(raw.publishedAt) : null;
  const compensation =
    raw.compensation?.compensationTierSummary?.trim() ||
    raw.compensation?.scrapeableCompensationSalarySummary?.trim() ||
    null;
  return {
    externalRoleId: raw.id,
    title: raw.title.trim(),
    location: typeof raw.location === "string" && raw.location.length > 0
      ? raw.location
      : null,
    departments,
    absoluteUrl,
    jdText,
    postedAt,
    compensation,
  };
}

function parseDate(s: string): Date | null {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Used only when descriptionPlain is missing. Mirrors the basic strip
// in lever.ts — block tags → newlines, drop remaining tags, decode
// common entities. Not a full HTML→Markdown pass.
function stripBasicHtml(html: string): string {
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

function boardUrl(slug: string): string {
  return `https://jobs.ashbyhq.com/${slug}`;
}

// Ashby's JSON API does 404 unknown slugs, so verifySlugExists is
// mostly defensive. Kept for symmetry across adapters — if Ashby ever
// changes the API to return 200 [] like Lever, the route's
// zero-result demote path will still self-heal.
async function verifySlugExists(slug: string): Promise<boolean | null> {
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

export const ashbyAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["ramp", "notion"],
  vendor: "ashby",
  displayName: "Ashby",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
