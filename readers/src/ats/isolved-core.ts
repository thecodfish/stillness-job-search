// Shared reader for isolved's hiring platform, sold as ApplicantPro in the US
// and PrevueAPS in Canada (AZI-298). Both serve a tenant board at
// https://<tenant>.<host>/jobs/ and read it from the same JSON endpoint:
//
//   1. GET /jobs/ on the tenant host. The page names the board's domain id
//      (`domainId: 123`, `data-domain-id="123"`, `siteId` or a
//      `/core/jobs/123` URL).
//   2. GET /core/jobs/<domainId>?getParams={}
//      { success, data: { jobs: [{ id, title, jobUrl, jobLocation, city,
//        abbreviation, stateName, startDateRef }] } }
//
// The list has no JD. The posting page carries it in JobPosting JSON-LD,
// which fetchIsolvedDetail reads.
//
// Endpoints learned from career-ops (providers/applicantpro.mjs and
// providers/prevueaps.mjs, MIT, (c) 2026 Santiago Fernández de Valderrama);
// see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: callers pass only their own vendor's tenant origin; redirects are
// refused and the domain id is digits only.

import { dateOf, httpsUrl, idOf, inlineText, jsonLdJobDescription, place, vendorFetch, vendorJson, vendorText } from "./http-helpers";
import { type AtsRole, type AtsRoleList, AtsFetchError, markTruncated } from "./types";

export const ISOLVED_TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_RES = [
  /\/core\/jobs\/(\d{1,12})/,
  /data-domain-id\s*=\s*["'](\d{1,12})["']/i,
  /domainId['"]?\s*[:=]\s*['"]?(\d{1,12})/,
  /siteId['"]?\s*[:=]\s*['"]?(\d{1,12})/,
];
const MAX_ROLES = 1000;

/** The board's domain id from its /jobs/ page, or null. Exported for tests. */
export function extractIsolvedDomainId(html: string): string | null {
  if (typeof html !== "string") return null;
  for (const re of DOMAIN_RES) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}

type IsolvedJob = {
  id?: unknown;
  title?: unknown;
  jobUrl?: unknown;
  jobLocation?: unknown;
  city?: unknown;
  abbreviation?: unknown;
  stateName?: unknown;
  startDateRef?: unknown;
};

/** Map the /core/jobs answer to roles. Exported for tests. */
export function parseIsolvedJobs(vendor: string, json: unknown, origin: string): AtsRole[] {
  const data = (json as { data?: { jobs?: unknown } } | null)?.data;
  if (!data || !Array.isArray(data.jobs)) throw new AtsFetchError(`${vendor}: jobs answer has no data.jobs list`, vendor);
  const host = new URL(origin).hostname;
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const j of data.jobs as IsolvedJob[]) {
    const id = idOf(j?.id);
    const title = inlineText(j?.title);
    if (!id || !/^\d{1,12}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const link = httpsUrl(j.jobUrl, (h) => h === host) ?? `${origin}/jobs/${id}`;
    const location = inlineText(j.jobLocation) || place(j.city, j.abbreviation || j.stateName) || null;
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: link,
      jdText: "",
      postedAt: dateOf(inlineText(j.startDateRef)),
    });
  }
  return roles;
}

/**
 * `getParams` only tells the endpoint which columns the page shows; the full
 * record comes back either way. ApplicantPro sends `{}`; PrevueAPS's own page
 * sends its display flags, so its reader passes those.
 */
export async function fetchIsolvedBoard(
  vendor: string,
  origin: string,
  label: string,
  getParams: Record<string, unknown> = {},
): Promise<AtsRoleList> {
  const html = await vendorText(vendor, `${origin}/jobs/`, { label: `${label} board page`, headers: { accept: "text/html" } });
  const domainId = extractIsolvedDomainId(html);
  if (!domainId) throw new AtsFetchError(`${vendor}: no domain id on the ${label} board page`, vendor);
  const json = await vendorJson<unknown>(vendor, `${origin}/core/jobs/${domainId}?getParams=${encodeURIComponent(JSON.stringify(getParams))}`, {
    label: `${label} jobs`,
    headers: { "x-requested-with": "XMLHttpRequest" },
  });
  const roles = parseIsolvedJobs(vendor, json, origin);
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

/** The JD from a posting page's JSON-LD, or null on any failure. */
export async function fetchIsolvedDetail(vendor: string, url: string): Promise<{ jdText: string } | null> {
  try {
    const res = await vendorFetch(vendor, url, { label: "posting", headers: { accept: "text/html" } });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
