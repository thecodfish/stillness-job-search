// Oracle Recruiting Cloud (AZI-294). Employers on Oracle Fusion HCM (JPMorgan
// Chase and others) publish a Candidate Experience site at
//
//   https://<pod>.fa[.<region>][.ocs].oraclecloud[N].com
//       /hcmUI/CandidateExperience/<lang>/sites/<site>/requisitions
//
// and the site reads Oracle's public REST resources:
//
//   GET /hcmRestApi/resources/latest/recruitingCEJobRequisitions
//       ?onlyData=true&expand=requisitionList.secondaryLocations
//       &finder=findReqs;siteNumber=<site>,limit=<n>,offset=<n>,
//               sortBy=POSTING_DATES_DESC
//   { items: [{ TotalJobsCount, requisitionList: [{ Id, Title,
//     PrimaryLocation, secondaryLocations: [{ Name }], WorkplaceTypeCode,
//     PostedDate, JobFamily, ShortDescriptionStr }] }] }
//
//   GET /hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails
//       ?expand=all&onlyData=true&finder=ById;Id="<id>",siteNumber=<site>
//   { items: [{ ExternalDescriptionStr, ExternalResponsibilitiesStr,
//     ExternalQualificationsStr, ... }] }
//
// The list carries only a short summary, so this adapter is a detail-fetch
// vendor: the per-job-scoring layer calls fetchRoleDetail for just the
// roles it scores.
//
// Posting: https://<host>/hcmUI/CandidateExperience/<lang>/sites/<site>/job/<id>
//
// List endpoint and payload shape learned from career-ops
// (providers/oraclecloud.mjs, MIT, (c) 2026 Santiago Fernández de
// Valderrama; see THIRD_PARTY_NOTICES.md); the detail resource is Oracle's
// documented companion. Neither could be read live from the build sandbox,
// so both parsers fail soft: an unexpected list body throws AtsFetchError
// (the company shows as unreadable, as today), and an unexpected detail
// body returns null (that role is scored without a JD). Fresh
// implementation.
//
// Slug: `<host>|<site>`, e.g. `jpmc.fa.oraclecloud.com|CX_1001`.
//
// SSRF: only hosts matching HOST_RE are ever fetched, with redirects refused.

import { stripJdHtml } from "./greenhouse";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  readVendorJson,
} from "./types";

const HOST_RE = /^[a-z0-9-]+\.fa\.(?:[a-z0-9-]+\.)?(?:ocs\.)?oraclecloud(?:[1-9][0-9]?)?\.com$/;
const SITE_RE = /^[A-Za-z0-9_]{1,40}$/;
const ID_RE = /^\d{1,20}$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 4;
const MAX_ROLES = 300;
const FETCH_TIMEOUT_MS = 15000;
const DETAIL_TIMEOUT_MS = 6000;

type OracleSlug = { host: string; site: string };

/** Exported for tests. */
export function decodeOracleSlug(slug: string): OracleSlug | null {
  const [host, site, ...rest] = slug.split("|");
  if (rest.length > 0 || !host || !site) return null;
  if (!HOST_RE.test(host) || !SITE_RE.test(site)) return null;
  return { host, site };
}

function siteBase(s: OracleSlug): string {
  return `https://${s.host}/hcmUI/CandidateExperience/en/sites/${s.site}`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!HOST_RE.test(host)) return null;
  const m = url.pathname.match(/\/hcmUI\/CandidateExperience\/[A-Za-z-]+\/sites\/([^/?#]+)(\/.*)?$/i);
  if (!m || !SITE_RE.test(m[1])) return null;
  const rest = m[2] ?? "";
  const job = rest.match(/^\/(?:job|requisitions\/preview)\/(\d+)/);
  return { slug: `${host}|${m[1]}`, jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  const s = decodeOracleSlug(slug);
  if (!s) return `https://${slug.split("|")[0]}`;
  return `${siteBase(s)}/requisitions`;
}

type RawRequisition = {
  Id?: string | number;
  Title?: string;
  PrimaryLocation?: string | null;
  secondaryLocations?: { Name?: string }[] | null;
  WorkplaceTypeCode?: string | null;
  WorkplaceType?: string | null;
  PostedDate?: string | null;
  JobFamily?: string | null;
};

type ListBody = {
  items?: { TotalJobsCount?: number; requisitionList?: RawRequisition[] }[];
};

function locationOf(r: RawRequisition): string | null {
  const places: string[] = [];
  const primary = (r.PrimaryLocation ?? "").trim();
  if (primary) places.push(primary);
  for (const l of r.secondaryLocations ?? []) {
    const n = (l?.Name ?? "").trim();
    if (n && !places.includes(n)) places.push(n);
  }
  let place = places.slice(0, 3).join("; ");
  if (places.length > 3) place = `${place} +${places.length - 3} more`;
  const code = (r.WorkplaceTypeCode ?? r.WorkplaceType ?? "").toUpperCase();
  if (code.includes("REMOTE") && !/\bremote\b/i.test(place)) place = place ? `${place} · Remote` : "Remote";
  if (code.includes("HYBRID") && !/\bhybrid\b/i.test(place)) place = place ? `${place} · Hybrid` : "Hybrid";
  return place || null;
}

/** Normalize one recruitingCEJobRequisitions page. Exported for tests. */
export function parseOracleRequisitions(body: unknown, slug: string): {
  roles: AtsRole[];
  total: number | null;
  pageSize: number;
} {
  const s = decodeOracleSlug(slug);
  const items = (body as ListBody | null)?.items;
  if (!s || !Array.isArray(items)) {
    throw new AtsFetchError(`oraclecloud returned an unexpected body for ${slug}`, "oraclecloud");
  }
  const first = items[0];
  const list = Array.isArray(first?.requisitionList) ? first.requisitionList : [];
  const roles: AtsRole[] = [];
  for (const r of list) {
    const id = r?.Id != null ? String(r.Id) : "";
    if (!ID_RE.test(id) || !r.Title?.trim()) continue;
    const posted = r.PostedDate ? Date.parse(r.PostedDate) : NaN;
    const family = typeof r.JobFamily === "string" ? r.JobFamily.trim() : "";
    roles.push({
      externalRoleId: id,
      title: r.Title.trim(),
      location: locationOf(r),
      departments: family ? [family] : [],
      absoluteUrl: `${siteBase(s)}/job/${id}`,
      // The list has only a short summary; fetchRoleDetail fills the JD
      // for the roles that get scored.
      jdText: "",
      postedAt: Number.isNaN(posted) ? null : new Date(posted),
    });
  }
  return {
    roles,
    total: typeof first?.TotalJobsCount === "number" ? first.TotalJobsCount : null,
    pageSize: list.length,
  };
}

function listUrl(s: OracleSlug, offset: number): string {
  // Site and offset are validated or numeric, so the finder goes in raw,
  // the way Oracle's own site sends it.
  const finder =
    `findReqs;siteNumber=${s.site},limit=${PAGE_SIZE},offset=${offset},sortBy=POSTING_DATES_DESC`;
  return (
    `https://${s.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions` +
    `?onlyData=true&expand=requisitionList.secondaryLocations&finder=${finder}`
  );
}

async function fetchPage(s: OracleSlug, slug: string, offset: number): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(listUrl(s, offset), {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching oraclecloud ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "oraclecloud",
    );
  }
  if (res.status === 404 || (res.status >= 300 && res.status < 400)) {
    throw new AtsFetchError(`oraclecloud site not found: ${slug}`, "oraclecloud", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(`oraclecloud responded ${res.status} for ${slug}`, "oraclecloud", res.status);
  }
  return readVendorJson<unknown>(res, "oraclecloud");
}

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  const s = decodeOracleSlug(slug);
  if (!s) throw new AtsFetchError(`oraclecloud slug malformed: ${slug}`, "oraclecloud");
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let offset = 0;
  for (let page = 0; page < MAX_PAGES && roles.length < MAX_ROLES; page++) {
    let parsed: ReturnType<typeof parseOracleRequisitions>;
    try {
      parsed = parseOracleRequisitions(await fetchPage(s, slug, offset), slug);
    } catch (e) {
      if (page > 0 && roles.length > 0) break;
      throw e;
    }
    for (const r of parsed.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      if (roles.length >= MAX_ROLES) break;
    }
    if (parsed.pageSize === 0) break;
    offset += parsed.pageSize;
    if (parsed.total != null && offset >= parsed.total) break;
  }
  return roles;
}

type DetailBody = {
  items?: {
    ExternalDescriptionStr?: string | null;
    ExternalResponsibilitiesStr?: string | null;
    ExternalQualificationsStr?: string | null;
  }[];
};

/** Join the detail resource's JD parts into plain text. Exported for tests. */
export function oracleDetailText(body: unknown): string {
  const item = (body as DetailBody | null)?.items?.[0];
  if (!item) return "";
  return [item.ExternalDescriptionStr, item.ExternalResponsibilitiesStr, item.ExternalQualificationsStr]
    .map((part) => stripJdHtml(part ?? ""))
    .filter(Boolean)
    .join("\n\n");
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  // Re-parse with our own strict parser so only real Oracle hosts are ever
  // fetched, then rebuild the detail URL from the parsed parts.
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  const s = decodeOracleSlug(parsed.slug);
  if (!s) return null;
  // jobId is digits and site is [A-Za-z0-9_], so only the quotes need escaping.
  const finder = `ById;Id=%22${parsed.jobId}%22,siteNumber=${s.site}`;
  const url =
    `https://${s.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails` +
    `?expand=all&onlyData=true&finder=${finder}`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  const jdText = oracleDetailText(body);
  return jdText ? { jdText } : null;
}

export const oraclecloudAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  // Both JPMorgan sites for now; swap one for another tenant once we track one.
  checkBoards: ["jpmc.fa.oraclecloud.com|CX_1002", "jpmc.fa.oraclecloud.com|CX_1001"],
  vendor: "oraclecloud",
  displayName: "Oracle Recruiting",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
