// Rippling ATS. Public per-board REST API, no auth:
//   GET https://ats.rippling.com/api/v2/board/<slug>/jobs?page=N&pageSize=M
//
// Single host, slug as the first path segment (like Greenhouse / Lever /
// Gem — NOT Workday's per-customer subdomain). Public board URLs:
//   https://ats.rippling.com/[<locale>/]<slug>[/jobs]
// with posting pages at
//   https://ats.rippling.com/[<locale>/]<slug>/jobs/<uuid>
// The optional locale prefix (en-US, fr-FR, …) is decorative; the API
// is locale-agnostic, so we strip it on parse.
//
// List response: { items: [...], page, pageSize, totalItems, totalPages }.
// Each item carries id, name, url, department.name, and locations[] with
// per-location workplaceType (REMOTE/ONSITE/HYBRID). JD text is NOT in
// the list — it lives on a per-posting detail endpoint — so we skip
// detail fetches here, matching the SmartRecruiters / Gem convention
// (smartrecruiters.ts:14-16). AZI-31 (fit grouping) owns jdText.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  type AtsRoleList,
  AtsFetchError,
  markTruncated,
  readVendorJson,
} from "./types";

const RIPPLING_HOST = "ats.rippling.com";
// Locale path prefixes (en-US, fr-FR, en, …) that sit before the slug
// when a visitor switches language. Same strip trick as Workday.
const LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
const PAGE_SIZE = 50;
// Defensive ceiling. Rippling customers are mostly startups with small
// boards, but cap pagination so a misbehaving response can't loop.
const MAX_PAGES = 20;

export function parseRipplingUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.hostname.toLowerCase() !== RIPPLING_HOST) return null;

  const segments = url.pathname.split("/").filter(Boolean);
  let i = 0;
  if (segments[i] && LOCALE_RE.test(segments[i])) i++;
  const slug = segments[i];
  if (!slug) return null;
  i++;

  // Posting URL: <slug>/jobs/<uuid>. The board form is <slug> or
  // <slug>/jobs (no trailing id).
  let jobId: string | null = null;
  if (segments[i] === "jobs" && segments[i + 1]) {
    jobId = segments[i + 1];
  }
  return { slug, jobId };
}

type RawRipplingLocation = {
  name?: string;
  country?: string;
  countryCode?: string;
  state?: string | null;
  stateCode?: string | null;
  city?: string | null;
  workplaceType?: string;
};

type RawRipplingJob = {
  id?: string;
  name?: string;
  url?: string;
  department?: { name?: string } | null;
  locations?: RawRipplingLocation[];
};

type RawRipplingResponse = {
  items?: RawRipplingJob[];
  page?: number;
  pageSize?: number;
  totalItems?: number;
  totalPages?: number;
};

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const collected: RawRipplingJob[] = [];
  // AZI-283: false if we stop at MAX_PAGES with pages left.
  let exhausted = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `https://${RIPPLING_HOST}/api/v2/board/${encodeURIComponent(slug)}/jobs?page=${page}&pageSize=${PAGE_SIZE}`;
    let res: Response;
    try {
      res = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching rippling slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
        "rippling",
      );
    }
    if (res.status === 404) {
      throw new AtsFetchError(
        `rippling board not found: ${slug}`,
        "rippling",
        404,
      );
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `rippling responded ${res.status} for slug ${slug}`,
        "rippling",
        res.status,
      );
    }
    const data = await readVendorJson<RawRipplingResponse>(res, "rippling");
    const items = Array.isArray(data.items) ? data.items : [];
    collected.push(...items);
    const totalPages =
      typeof data.totalPages === "number" ? data.totalPages : page + 1;
    if (items.length === 0 || page + 1 >= totalPages) {
      exhausted = true;
      break;
    }
  }

  const roles = collected
    .map((raw) => normalizePosting(raw, slug))
    .filter((p): p is AtsRole => p !== null);
  return exhausted ? roles : markTruncated(roles);
}

function normalizePosting(raw: RawRipplingJob, slug: string): AtsRole | null {
  const externalRoleId = raw.id?.trim();
  if (!externalRoleId || !raw.name) return null;

  const department = raw.department?.name?.trim();
  const departments = department ? [department] : [];

  return {
    externalRoleId,
    title: raw.name.trim(),
    location: formatLocation(raw.locations),
    departments,
    // The list response hands us the canonical posting URL directly;
    // fall back to the stable construction if it's ever missing.
    absoluteUrl:
      raw.url?.trim() ||
      `https://${RIPPLING_HOST}/${slug}/jobs/${externalRoleId}`,
    jdText: "",
    postedAt: null,
  };
}

function formatLocation(locs: RawRipplingLocation[] | undefined): string | null {
  const labels = (locs ?? [])
    .map((l) => {
      // Rippling's `name` is already human-readable and encodes remote
      // ("Remote (United States)"). Prefer it; otherwise assemble from
      // city/state/country, and prefix Remote when the workplace type
      // says so but the label doesn't already.
      const base =
        l.name?.trim() ||
        [l.city, l.state, l.country]
          .filter((s): s is string => typeof s === "string" && s.length > 0)
          .join(", ");
      if (!base) return "";
      const isRemote = l.workplaceType?.toUpperCase() === "REMOTE";
      return isRemote && !/remote/i.test(base) ? `Remote · ${base}` : base;
    })
    .filter((s) => s.length > 0);
  const unique = Array.from(new Set(labels));
  return unique.length > 0 ? unique.join(" · ") : null;
}

function boardUrl(slug: string): string {
  return `https://${RIPPLING_HOST}/${slug}`;
}

// Defensive: if the API ever returns 200 with empty items for an unknown
// slug (rather than 404), the board page HEAD is the tiebreaker — same
// role verifySlugExists plays for Lever. The 404 path above is the
// common case.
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

export const ripplingAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["rippling", "join-the-hipcamp-team"],
  vendor: "rippling",
  displayName: "Rippling",
  parseUrl: parseRipplingUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
