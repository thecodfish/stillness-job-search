// ADP "My Jobs" career sites (AZI-298). A site lives at
//
//   https://myjobs.adp.com/<site>/cx/job-listing
//
// and reads from a public, no-auth API on the same host, keyed by the
// tenant's `orgoid`, which the site name resolves to:
//
//   GET /public/staffing/v1/career-site/<site>          -> { orgoid }
//   GET /public/staffing/v1/job-requisitions?rb=CareerSite&$top=200&$skip=N
//       header orgoid: <orgoid>
//   -> { jobRequisitions: [ { reqId, jobTitle | publishedJobTitle |
//          requisitionTitle, requisitionLocations: [ { address: { cityName,
//          countrySubdivisionLevel1: { codeValue, longName },
//          country: { codeValue } }, nameCode } ], postingDate? } ], count }
//
// The list has no JD; fetchRoleDetail reads it from
// /job-requisitions/<reqId>?rb=CareerSite&lang=en_US (jobDescription and
// jobQualifications). Postings live at /<site>/cx/job-details?reqId=<id>.
//
// Endpoints and payloads learned from career-ops (providers/adp-myjobs.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only myjobs.adp.com is fetched, redirects refused.

import { dateOf, htmlText, idOf, joinLocations, place, sleep, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "adpmyjobs";
const HOST = "myjobs.adp.com";
const API = `https://${HOST}/public/staffing/v1`;
const SITE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ORGOID_RE = /^[A-Za-z0-9]{8,64}$/;
const REQ_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(["public", "admin", "static", "assets", "api"]);
const PAGE_SIZE = 200;
const MAX_PAGES = 3;
const MAX_ROLES = 500;

function validSite(s: string): boolean {
  return SITE_RE.test(s) && !RESERVED.has(s.toLowerCase());
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST) return null;
  const site = url.pathname.split("/").filter(Boolean)[0] ?? "";
  if (!validSite(site)) return null;
  const req = url.searchParams.get("reqId");
  return { slug: site, jobId: req && REQ_RE.test(req) ? req : null };
}

function boardUrl(slug: string): string {
  return `https://${HOST}/${encodeURIComponent(slug)}/cx/job-listing`;
}

function postingUrl(site: string, reqId: string): string {
  return `https://${HOST}/${encodeURIComponent(site)}/cx/job-details?rb=CareerSite&reqId=${encodeURIComponent(reqId)}`;
}

async function orgoidFor(site: string): Promise<string> {
  const json = await vendorJson<{ orgoid?: unknown }>(VENDOR, `${API}/career-site/${encodeURIComponent(site)}`, {
    label: `${site} career site`,
    headers: { "accept-language": "en-US" },
  });
  const orgoid = str(json?.orgoid);
  if (!ORGOID_RE.test(orgoid)) throw new AtsFetchError(`adpmyjobs: no orgoid for career site ${site}`, VENDOR);
  return orgoid;
}

function locationOf(row: Record<string, unknown>): string | null {
  const list = Array.isArray(row.requisitionLocations) ? (row.requisitionLocations as Record<string, unknown>[]) : [];
  return joinLocations(
    list.map((loc) => {
      const a = (loc?.address ?? {}) as {
        cityName?: unknown;
        countrySubdivisionLevel1?: { codeValue?: unknown; longName?: unknown };
        country?: { codeValue?: unknown };
      };
      const sub = str(a.countrySubdivisionLevel1?.codeValue);
      const region = /^[A-Za-z]{2,3}$/.test(sub) ? sub : str(a.countrySubdivisionLevel1?.longName) || sub;
      const nameCode = (loc?.nameCode ?? {}) as { longName?: unknown; shortName?: unknown };
      return place(a.cityName, region, a.country?.codeValue) || str(nameCode.longName) || str(nameCode.shortName);
    }),
  );
}

/** Parse one job-requisitions page. Exported for tests. */
export function parseAdpMyJobsPage(site: string, json: unknown): { roles: AtsRole[]; rows: number; total: number | null } {
  const page = (json && typeof json === "object" ? json : {}) as { jobRequisitions?: unknown; count?: unknown };
  if (!Array.isArray(page.jobRequisitions)) {
    throw new AtsFetchError("adpmyjobs: response has no jobRequisitions array", VENDOR);
  }
  const roles: AtsRole[] = [];
  for (const row of page.jobRequisitions as Record<string, unknown>[]) {
    if (!row || typeof row !== "object") continue;
    const reqId = idOf(row.reqId);
    const title = str(row.jobTitle) || str(row.publishedJobTitle) || str(row.requisitionTitle);
    if (!reqId || !title || !REQ_RE.test(reqId)) continue;
    roles.push({
      externalRoleId: reqId,
      title,
      location: locationOf(row),
      departments: [],
      absoluteUrl: postingUrl(site, reqId),
      jdText: "",
      postedAt: dateOf(row.postingDate),
    });
  }
  const total = typeof page.count === "number" && Number.isInteger(page.count) ? page.count : null;
  return { roles, rows: page.jobRequisitions.length, total };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSite(slug)) throw new AtsFetchError(`adpmyjobs site malformed: ${slug}`, VENDOR);
  const orgoid = await orgoidFor(slug);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let skip = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(250);
    const json = await vendorJson<unknown>(
      VENDOR,
      `${API}/job-requisitions?rb=CareerSite&$top=${PAGE_SIZE}&$skip=${skip}`,
      { label: `${slug} page ${page + 1}`, headers: { orgoid, "accept-language": "en-US" } },
    );
    const { roles: batch, rows, total } = parseAdpMyJobsPage(slug, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    skip += rows;
    if (rows < PAGE_SIZE || added === 0 || (total !== null && skip >= total)) return roles.slice(0, MAX_ROLES);
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

/** JD text from a requisition detail response. Exported for tests. */
export function adpMyJobsDetailText(json: unknown): string {
  const list = (json as { jobRequisitions?: unknown })?.jobRequisitions;
  const d = (Array.isArray(list) ? list[0] : null) as Record<string, unknown> | null;
  if (!d) return "";
  return [htmlText(d.jobDescription), htmlText(d.jobQualifications)].filter(Boolean).join("\n\n");
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  try {
    const orgoid = await orgoidFor(parsed.slug);
    const json = await vendorJson<unknown>(
      VENDOR,
      `${API}/job-requisitions/${encodeURIComponent(parsed.jobId)}?rb=CareerSite&lang=en_US`,
      { label: `${parsed.slug} posting ${parsed.jobId}`, headers: { orgoid, "accept-language": "en-US" } },
    );
    const jdText = adpMyJobsDetailText(json);
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const adpmyjobsAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["vitrocareers", "everbank"],
  vendor: VENDOR,
  displayName: "ADP",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
