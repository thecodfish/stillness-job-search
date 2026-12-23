// SmartRecruiters Posting API. Public per-company endpoint, no auth:
//   GET https://api.smartrecruiters.com/v1/companies/<slug>/postings?limit=100&offset=N
//
// Public board URLs live at https://careers.smartrecruiters.com/<slug>
// with posting pages at .../<slug>/<numericId>-<title-slug>. The id
// portion comes first and is extracted by splitting on the first dash.
//
// Response shape: { offset, limit, totalFound, content: [...] }. Each
// posting in `content` is a SUMMARY — the full JD lives under
// `jobAd.sections` and is only returned by the per-posting detail
// endpoint. We deliberately don't fetch per-posting details here: big
// SmartRecruiters customers can have 200+ open postings (Western Digital,
// Nielsen), and one HTTP call per posting would dominate fetch time and
// rate-limit budget. AZI-31 (fit grouping) is the consumer of jdText
// and can choose its own per-role detail fetch strategy when needed.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  type AtsRoleList,
  AtsFetchError,
  markTruncated,
  readVendorJson,
} from "./types";

const SMARTRECRUITERS_BOARD_HOSTS = new Set(["careers.smartrecruiters.com"]);
const PAGE_SIZE = 100;

function parseUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!SMARTRECRUITERS_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  // Posting URLs look like /<slug>/<numericId>-<title-slug>. Pull just
  // the id prefix (before the first dash) so it matches what the API
  // returns as posting.id. Strings without a dash pass through as-is.
  const jobId = segments.length >= 2 ? segments[1].split("-")[0] : null;
  return { slug, jobId: jobId || null };
}

type RawSrLocation = {
  city?: string;
  region?: string;
  country?: string;
  remote?: boolean;
} | null;

type RawSrLabel = { id?: string; label?: string } | null;

type RawSrPosting = {
  id?: string;
  uuid?: string;
  name?: string;
  refNumber?: string;
  releasedDate?: string;
  location?: RawSrLocation;
  department?: RawSrLabel;
  function?: RawSrLabel;
  industry?: RawSrLabel;
  typeOfEmployment?: { label?: string } | null;
  experienceLevel?: RawSrLabel;
  // SmartRecruiters returns a few different URL flavors. `ref` is the
  // API ref, `applyUrl` is the apply page, `language.code` etc. are
  // metadata. Prefer the public posting URL.
  postingUrl?: string;
  applyUrl?: string;
};

type RawSrListResponse = {
  offset?: number;
  limit?: number;
  totalFound?: number;
  content?: RawSrPosting[];
};

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  // Paginate until we've fetched every posting. Most customers fit in
  // one page (100), but enterprise customers (Nielsen, Western Digital)
  // need 2-4 pages. Hard cap at 10 pages = 1,000 postings to avoid
  // runaway loops on a misbehaving response.
  const collected: RawSrPosting[] = [];
  let offset = 0;
  // AZI-283: false if we stop at the page cap with postings left.
  let exhausted = false;
  for (let page = 0; page < 10; page++) {
    const url = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=${PAGE_SIZE}&offset=${offset}`;
    let res: Response;
    try {
      res = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching smartrecruiters slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
        "smartrecruiters",
      );
    }
    if (res.status === 404) {
      throw new AtsFetchError(
        `smartrecruiters slug not found: ${slug}`,
        "smartrecruiters",
        404,
      );
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `smartrecruiters responded ${res.status} for slug ${slug}`,
        "smartrecruiters",
        res.status,
      );
    }
    const data = await readVendorJson<RawSrListResponse>(res, "smartrecruiters");
    const page_rows = Array.isArray(data.content) ? data.content : [];
    collected.push(...page_rows);
    const total = typeof data.totalFound === "number" ? data.totalFound : collected.length;
    offset += page_rows.length;
    if (page_rows.length === 0 || offset >= total) {
      exhausted = true;
      break;
    }
  }

  const roles = collected
    .map((raw) => normalizePosting(raw, slug))
    .filter((p): p is AtsRole => p !== null);
  return exhausted ? roles : markTruncated(roles);
}

function normalizePosting(raw: RawSrPosting, slug: string): AtsRole | null {
  if (!raw.id || !raw.name) return null;
  // SmartRecruiters splits "department" + "function"; surface both,
  // deduped (same shape as the lever and ashby adapters).
  const departments = Array.from(
    new Set(
      [raw.department?.label, raw.function?.label]
        .filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  );
  const location = formatLocation(raw.location ?? null);
  // The list endpoint doesn't return postingUrl/applyUrl — those are
  // only on the per-posting detail response. Construct the canonical
  // public URL from slug + id; the `<id>-<title-slug>` form is what
  // SmartRecruiters' own site links to, but the bare `<id>` form
  // also resolves (the title slug is decorative).
  const absoluteUrl =
    raw.postingUrl ??
    raw.applyUrl ??
    `https://careers.smartrecruiters.com/${slug}/${raw.id}`;
  const postedAt = raw.releasedDate ? parseDate(raw.releasedDate) : null;
  return {
    externalRoleId: raw.id,
    title: raw.name.trim(),
    location,
    departments,
    absoluteUrl,
    // Intentionally empty — see the file-level comment. The list
    // endpoint doesn't return JD text; per-posting detail fetches are
    // deferred to whichever consumer actually needs the body.
    jdText: "",
    postedAt,
  };
}

function formatLocation(loc: RawSrLocation): string | null {
  if (!loc) return null;
  if (loc.remote) {
    const where = [loc.city, loc.region, loc.country]
      .filter((s): s is string => typeof s === "string" && s.length > 0)
      .join(", ");
    return where ? `Remote · ${where}` : "Remote";
  }
  const parts = [loc.city, loc.region, loc.country].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  return parts.length > 0 ? parts.join(", ") : null;
}

function parseDate(s: string): Date | null {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function boardUrl(slug: string): string {
  return `https://careers.smartrecruiters.com/${slug}`;
}

// SmartRecruiters returns 404 from the API for unknown slugs (it's
// closer to Greenhouse than Lever in that regard), so the public-page
// HEAD is mostly defensive. Worth keeping for symmetry — if the API
// behavior changes, the zero-result self-heal path keeps working.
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

export const smartrecruitersAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["freshworks", "ServiceNow"],
  vendor: "smartrecruiters",
  displayName: "SmartRecruiters",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
