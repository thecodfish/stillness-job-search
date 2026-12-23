// Workable. Two distinct public backends, depending on which Workable
// tier the customer is on:
//
//   Legacy (apply.workable.com Widget API), keyed by account subdomain:
//     GET https://apply.workable.com/api/v1/widget/accounts/<slug>?details=true
//     Board: https://apply.workable.com/<slug>[/j/<shortcode>]
//     Branded:  https://<slug>.workable.com
//
//   "Jobs by Workable" (jobs.workable.com), keyed by opaque accountId:
//     GET https://jobs.workable.com/api/v1/companies/<accountId>[?pageToken=…]
//     Board: https://jobs.workable.com/company/<accountId>/jobs-at-<vanity>
//
// The two backends serve disjoint sets of customers — a company on the
// new tier may have a legacy widget shell that still returns its name
// but reports zero jobs. We discriminate inside the slug via a "jobs:"
// prefix (cf. Workday's composite slug pattern), so all Workable
// routing stays under one vendor key. Format:
//
//   Legacy:    "acme"                                 → apply.workable.com
//   New tier:  "jobs:<accountId>:<vanity-tail>"       → jobs.workable.com
//
// The vanity tail is stored only so boardUrl can reconstruct the
// canonical URL; the fetch path uses accountId.
//
// jobs.workable.com list response (from the SSR initialState payload):
//   { id, title, totalSize, jobs: [{ id, title, description (HTML),
//     employmentType, url, locations, location, created, updated,
//     workplace, isFeatured, ... }], nextPageToken }
// JD text is inline — no detail endpoint needed.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  type AtsRoleList,
  AtsFetchError,
  markTruncated,
  readVendorJson,
} from "./types";

const WORKABLE_APPLY_HOST = "apply.workable.com";
const WORKABLE_JOBS_HOST = "jobs.workable.com";
const WORKABLE_BRANDED_SUFFIX = ".workable.com";
// Sentinel prefix on the persisted slug that routes through the new
// jobs.workable.com backend. Chosen because real Workable account
// slugs are typically [a-z0-9-]+ and never contain a colon.
const JOBS_SLUG_PREFIX = "jobs:";
const SLUG_SEP = ":";

// Pagination cap. jobs.workable.com returns 20 per page; 25 pages =
// 500 roles, plenty for any real board (Peakmade has 118 today).
const MAX_PAGES = 25;
// Hosts under .workable.com that aren't a customer subdomain — keep
// the parser from accepting marketing/portal pages as boards. In
// particular jobs.workable.com is Workable's central cross-customer
// job search portal (URLs like jobs.workable.com/en/view/<id>/...);
// it would otherwise parse as a customer with slug "jobs" and 404
// against the widget API. Note jobs.workable.com ALSO serves real
// per-company boards at /company/<accountId>/jobs-at-<slug> — those
// are handled explicitly below before this reserved-subdomain guard.
const WORKABLE_RESERVED_SUBDOMAINS = new Set([
  "www",
  "apply",
  "jobs",
  "blog",
  "help",
  "developers",
  "resources",
  "status",
  "accounts",
  "gateway",
]);

export function parseWorkableUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  // jobs.workable.com/company/<accountId>/jobs-at-<vanity> — a real
  // per-company board on Workable's new tier (distinct from the
  // /en/view/<id>/... portal, which we still reject below). The data
  // backend is jobs.workable.com/api/v1/companies/<accountId>, keyed
  // by the OPAQUE accountId — not the vanity tail. We encode both in
  // the slug ("jobs:<accountId>:<vanity>") so fetchJobs has the
  // accountId for the API and boardUrl can reconstruct the canonical
  // URL. (Earlier iteration used just the vanity tail and routed
  // through the apply.workable.com widget; the widget knows the slug
  // exists but returns zero jobs for new-tier customers.)
  if (host === WORKABLE_JOBS_HOST) {
    if (segments[0]?.toLowerCase() !== "company") return null;
    const accountId = segments[1];
    const tail = segments[2];
    const m = tail?.match(/^jobs-at-(.+)$/i);
    const vanity = m?.[1];
    if (!accountId || !vanity) return null;
    return {
      slug: `${JOBS_SLUG_PREFIX}${accountId}${SLUG_SEP}${vanity}`,
      jobId: null,
    };
  }

  // apply.workable.com/<slug>[/j/<shortcode>]
  if (host === WORKABLE_APPLY_HOST) {
    if (segments.length === 0) return null;
    const slug = segments[0];
    if (!slug) return null;
    // Posting URL: /<slug>/j/<shortcode>. The `j` marker is what
    // separates board paths from posting paths.
    const jobId =
      segments.length >= 3 && segments[1].toLowerCase() === "j"
        ? segments[2]
        : null;
    return { slug, jobId };
  }

  // <slug>.workable.com (branded subdomain). Strip the suffix to get
  // the slug; refuse known non-customer subdomains and bare workable.com.
  if (host.endsWith(WORKABLE_BRANDED_SUFFIX) && host !== "workable.com") {
    const slug = host.slice(0, -WORKABLE_BRANDED_SUFFIX.length);
    if (!slug || WORKABLE_RESERVED_SUBDOMAINS.has(slug)) return null;
    // Branded subdomain URLs typically don't carry posting ids in the
    // path; the apply.workable.com URL is the canonical posting form.
    return { slug, jobId: null };
  }

  return null;
}

// An entry in the job's `locations` array. `region` holds the
// state/province name (the top-level `state` field is the same value
// for the primary location). `hidden` flags locations Workable doesn't
// want surfaced.
type RawWorkableLocation = {
  city?: string;
  region?: string;
  country?: string;
  countryCode?: string;
  hidden?: boolean;
} | null;

type RawWorkableJob = {
  id?: string;
  code?: string;
  shortcode?: string;
  title?: string;
  url?: string;
  shortlink?: string;
  application_url?: string;
  description?: string;
  description_text?: string;
  description_plain?: string;
  requirements?: string;
  benefits?: string;
  // Top-level geographic fields for the primary location. NOTE: `state`
  // here is the US state / region NAME (e.g. "Illinois"), NOT a
  // publication status. The widget API only ever returns published
  // jobs, so there is nothing to filter on.
  city?: string;
  state?: string;
  country?: string;
  countryCode?: string;
  telecommuting?: boolean;
  locations?: RawWorkableLocation[];
  department?: string;
  function?: string;
  industry?: string;
  employment_type?: string;
  experience?: string;
  published_on?: string;
  created_at?: string;
};

type RawWorkableResponse = {
  name?: string;
  description?: string;
  jobs?: RawWorkableJob[];
};

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (slug.startsWith(JOBS_SLUG_PREFIX)) {
    return fetchJobsViaJobsHost(slug);
  }
  return fetchJobsViaApplyHost(slug);
}

async function fetchJobsViaApplyHost(slug: string): Promise<AtsRole[]> {
  const url = `https://${WORKABLE_APPLY_HOST}/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching workable slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "workable",
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`workable slug not found: ${slug}`, "workable", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `workable responded ${res.status} for slug ${slug}`,
      "workable",
      res.status,
    );
  }
  const data = await readVendorJson<RawWorkableResponse>(res, "workable");
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  // The widget repeats a posting once per location — a role open in
  // Chicago / Denver / Raleigh / Seattle arrives as four entries
  // sharing one shortcode. Collapse by externalRoleId, merging the
  // distinct location strings so the role appears once with all of its
  // locations. (No publication filter: the public widget only returns
  // published jobs.)
  const byId = new Map<
    string,
    { role: AtsRole; wheres: string[]; remote: boolean }
  >();
  for (const j of jobs) {
    const role = normalizePosting(j);
    if (!role) continue;
    const where = role.location; // bare geographic string, no "Remote" prefix
    const existing = byId.get(role.externalRoleId);
    if (existing) {
      if (where && !existing.wheres.includes(where)) existing.wheres.push(where);
      existing.remote = existing.remote || !!j.telecommuting;
    } else {
      byId.set(role.externalRoleId, {
        role,
        wheres: where ? [where] : [],
        remote: !!j.telecommuting,
      });
    }
  }
  // Apply "Remote" once per role rather than once per location, so a
  // remote multi-location posting reads "Remote · Chicago, IL · Denver, CO".
  return Array.from(byId.values()).map(({ role, wheres, remote }) => {
    const where = wheres.join(" · ");
    const location = remote
      ? where
        ? `Remote · ${where}`
        : "Remote"
      : where || null;
    return { ...role, location };
  });
}

function normalizePosting(raw: RawWorkableJob): AtsRole | null {
  const externalRoleId = raw.shortcode ?? raw.code ?? raw.id;
  if (!externalRoleId || !raw.title) return null;
  // Workable only exposes a single `department` field on the v1 widget
  // (no separate team), but we still wrap in an array so the shape
  // stays consistent with the other adapters.
  const departments = [raw.department]
    .filter((s): s is string => typeof s === "string" && s.length > 0);
  const location = formatLocation(raw, raw.locations?.[0] ?? null);
  // Prefer the canonical job URL when present; otherwise construct it
  // from the shortcode using Workable's stable per-posting pattern
  // (apply.workable.com/j/<shortcode>).
  const absoluteUrl =
    raw.url ??
    raw.shortlink ??
    raw.application_url ??
    `https://apply.workable.com/j/${externalRoleId}`;
  // Prefer plain text when Workable provides it; otherwise strip the
  // HTML `description`. Some accounts also surface separate
  // requirements/benefits — concatenate so the cache holds the full
  // role context (used by AZI-31 fit grouping later).
  const jdText = composeJdText(raw);
  const postedAt = parseDate(raw.published_on ?? raw.created_at);
  return {
    externalRoleId,
    title: raw.title.trim(),
    location,
    departments,
    absoluteUrl,
    jdText,
    postedAt,
  };
}

function composeJdText(raw: RawWorkableJob): string {
  if (raw.description_plain && raw.description_plain.trim()) {
    return raw.description_plain.trim();
  }
  if (raw.description_text && raw.description_text.trim()) {
    return raw.description_text.trim();
  }
  const sections = [raw.description, raw.requirements, raw.benefits]
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .map(stripBasicHtml)
    .filter(Boolean);
  return sections.join("\n\n").trim();
}

// Builds the bare geographic location string ("Chicago, Illinois,
// United States") from the `locations[]` entry when present, otherwise
// from the job's top-level city/state/country. The "Remote" prefix is
// applied by the caller (fetchJobs) so it isn't duplicated when several
// per-location entries of the same posting are merged.
function formatLocation(
  job: RawWorkableJob,
  loc: RawWorkableLocation,
): string | null {
  const city = loc?.city ?? job.city;
  const region = loc?.region ?? job.state;
  const country = loc?.country ?? job.country;
  const where = [city, region, country]
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .join(", ");
  return where || null;
}

function parseDate(s: string | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Used when Workable returns HTML (no plain-text field on this row).
// Mirrors the basic strip in lever.ts and ashby.ts — not a full
// HTML→Markdown pass, just block tags → newlines + entity decode.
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

// --- jobs.workable.com backend (new Workable tier) -------------------

type RawJobsHostLocation = {
  city?: string | null;
  subregion?: string | null;
  countryName?: string | null;
};

type RawJobsHostJob = {
  id?: string;
  title?: string;
  description?: string;
  employmentType?: string;
  department?: string;
  url?: string;
  language?: string;
  locations?: string[];
  location?: RawJobsHostLocation | null;
  created?: string;
  updated?: string;
  workplace?: string;
  state?: string;
};

type RawJobsHostResponse = {
  id?: string;
  title?: string;
  totalSize?: number;
  jobs?: RawJobsHostJob[];
  nextPageToken?: string | null;
};

function decodeJobsSlug(
  slug: string,
): { accountId: string; vanity: string } | null {
  if (!slug.startsWith(JOBS_SLUG_PREFIX)) return null;
  const rest = slug.slice(JOBS_SLUG_PREFIX.length);
  const idx = rest.indexOf(SLUG_SEP);
  // Allow the colon to be missing — store an empty vanity (boardUrl
  // falls back to the bare /company/<id> form). We only need accountId
  // for the API; vanity is decorative.
  const accountId = idx === -1 ? rest : rest.slice(0, idx);
  const vanity = idx === -1 ? "" : rest.slice(idx + 1);
  if (!accountId) return null;
  return { accountId, vanity };
}

async function fetchJobsViaJobsHost(slug: string): Promise<AtsRole[]> {
  const parts = decodeJobsSlug(slug);
  if (!parts) {
    throw new AtsFetchError(`workable jobs slug malformed: ${slug}`, "workable");
  }
  const { accountId } = parts;
  const base = `https://${WORKABLE_JOBS_HOST}/api/v1/companies/${encodeURIComponent(accountId)}`;

  const collected: RawJobsHostJob[] = [];
  // Pagination convention is unverified — best guess is the
  // Google-style `pageToken=…`. If that doesn't work, the first page
  // still loads and we get up to 20 roles instead of zero.
  let nextPageToken: string | null = null;
  // AZI-283: false if we stop at MAX_PAGES with a next page still offered.
  let exhausted = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = nextPageToken
      ? `${base}?pageToken=${encodeURIComponent(nextPageToken)}`
      : base;
    let res: Response;
    try {
      res = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching workable jobs accountId ${accountId}: ${e instanceof Error ? e.message : String(e)}`,
        "workable",
      );
    }
    if (res.status === 404) {
      throw new AtsFetchError(
        `workable jobs accountId not found: ${accountId}`,
        "workable",
        404,
      );
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `workable jobs responded ${res.status} for accountId ${accountId}`,
        "workable",
        res.status,
      );
    }
    const data = await readVendorJson<RawJobsHostResponse>(res, "workable");
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    collected.push(...jobs);
    nextPageToken = data.nextPageToken ?? null;
    if (!nextPageToken || jobs.length === 0) {
      exhausted = true;
      break;
    }
  }

  const roles = collected
    .map(normalizeJobsHostPosting)
    .filter((p): p is AtsRole => p !== null);
  return exhausted ? roles : markTruncated(roles);
}

function normalizeJobsHostPosting(raw: RawJobsHostJob): AtsRole | null {
  const externalRoleId = raw.id?.trim();
  if (!externalRoleId || !raw.title) return null;
  // state filter: include published OR anything missing (defensive —
  // the inline payload showed every entry as state="published").
  if (raw.state && raw.state !== "published") return null;

  const departments = raw.department?.trim()
    ? [raw.department.trim()]
    : [];
  // Prefer the human-readable `locations[]` string Workable already
  // composed ("Binghamton, New York, United States"); fall back to the
  // structured `location` object or "TELECOMMUTE" entries.
  const location = formatJobsHostLocation(raw);

  const absoluteUrl = raw.url?.trim() ?? "";
  return {
    externalRoleId,
    title: raw.title.trim(),
    location,
    departments,
    absoluteUrl,
    // JD text comes inline on this backend — no detail fetch needed.
    jdText: raw.description ? stripBasicHtml(raw.description) : "",
    postedAt: parseDate(raw.created),
  };
}

function formatJobsHostLocation(raw: RawJobsHostJob): string | null {
  const list = (raw.locations ?? [])
    .map((l) => l?.trim())
    .filter((l): l is string => !!l && l !== "TELECOMMUTE");
  const remote =
    raw.workplace?.toLowerCase() === "remote" ||
    (raw.locations ?? []).includes("TELECOMMUTE");
  const unique = Array.from(new Set(list));
  if (unique.length > 0) {
    return remote ? `Remote · ${unique.join(" · ")}` : unique.join(" · ");
  }
  // Fall back to the structured location object.
  const loc = raw.location;
  if (loc) {
    const parts = [loc.city, loc.subregion, loc.countryName]
      .filter((s): s is string => !!s);
    const where = parts.join(", ");
    if (where) return remote ? `Remote · ${where}` : where;
  }
  return remote ? "Remote" : null;
}

// --- shared ----------------------------------------------------------

function boardUrl(slug: string): string {
  const jobs = decodeJobsSlug(slug);
  if (jobs) {
    // Canonical jobs.workable.com URL form. Bare /company/<id> redirects
    // when vanity is empty, which is fine.
    return jobs.vanity
      ? `https://${WORKABLE_JOBS_HOST}/company/${jobs.accountId}/jobs-at-${jobs.vanity}`
      : `https://${WORKABLE_JOBS_HOST}/company/${jobs.accountId}`;
  }
  return `https://${WORKABLE_APPLY_HOST}/${slug}`;
}

// Workable's APIs 404 unknown slugs, but the HEAD on the public board
// page is symmetry with the other adapters and a safety net.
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

export const workableAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["huggingface", "skylight-frame"],
  vendor: "workable",
  displayName: "Workable",
  parseUrl: parseWorkableUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
