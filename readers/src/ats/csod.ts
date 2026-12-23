// Cornerstone OnDemand career sites (AZI-298). A site lives at
//
//   https://<tenant>.csod.com/ux/ats/careersite/<siteId>/home?c=<corp>
//
// and is read in two public, no-login steps:
//
//   1. GET the site's home page. Its small bootstrap HTML embeds an anonymous
//      token as "token":"eyJ...", and the response sets session cookies that
//      some tenants require alongside the token.
//   2. POST https://<tenant>.csod.com/services/x/career-site/v1/search
//      headers authorization: Bearer <token>, cookie: <those cookies>
//      body { careerSiteId, careerSitePageId, pageNumber (1-based), pageSize,
//             cultureId, cultureName, searchText, ...empty facets }
//      -> { data: { totalCount, requisitions: [ { requisitionId,
//             displayJobTitle, postingEffectiveDate: "M/D/YYYY",
//             locations: [ { city, state, country } ] } ] } }
//
// Postings live at .../careersite/<siteId>/home/requisition/<id>?c=<corp>. The
// search has no JD. The slug is "<tenant>/<siteId>", or
// "<tenant>/<siteId>/<corp>" when the corp name differs from the tenant.
//
// Endpoints, payloads and the cookie requirement learned from career-ops
// (providers/csod.mjs, MIT, (c) 2026 Santiago Fernández de Valderrama); see
// THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <tenant>.csod.com is fetched, redirects refused, and the cookies
// only ever go back to the host that set them.

import { dateOf, idOf, inlineText, joinLocations, place, sleep, str, vendorFetch, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "csod";
const SUFFIX = ".csod.com";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CORP_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED = new Set(["www", "api", "static", "cdn", "help", "status"]);
const PAGE_SIZE = 25;
const MAX_PAGES = 20;
const MAX_ROLES = 500;

type Site = { tenant: string; siteId: number; corp: string };

function decodeSlug(slug: string): Site | null {
  const [tenant, site, corp, ...rest] = slug.split("/");
  if (rest.length || !TENANT_RE.test(tenant ?? "") || RESERVED.has(tenant) || !/^\d{1,6}$/.test(site ?? "")) return null;
  const c = corp ?? tenant;
  if (!CORP_RE.test(c)) return null;
  return { tenant, siteId: Number(site), corp: c };
}

function encodeSlug(s: Site): string {
  return s.corp === s.tenant ? `${s.tenant}/${s.siteId}` : `${s.tenant}/${s.siteId}/${s.corp}`;
}

function origin(s: Site): string {
  return `https://${s.tenant}${SUFFIX}`;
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
  if (!host.endsWith(SUFFIX)) return null;
  const tenant = host.slice(0, -SUFFIX.length);
  const m = url.pathname.match(/^\/ux\/ats\/careersite\/(\d{1,6})(?:\/|$)/i);
  if (!m) return null;
  const site = decodeSlug(`${tenant}/${m[1]}/${url.searchParams.get("c") || tenant}`);
  if (!site) return null;
  const req = url.pathname.match(/\/requisition\/([^/]+)/i)?.[1];
  return { slug: encodeSlug(site), jobId: req && ID_RE.test(req) ? req : null };
}

function boardUrl(slug: string): string {
  const s = decodeSlug(slug);
  return s
    ? `${origin(s)}/ux/ats/careersite/${s.siteId}/home?c=${encodeURIComponent(s.corp)}`
    : `https://csod.com/`;
}

/** The anonymous token on the home page, or null. Exported for tests. */
export function extractCsodToken(html: string): string | null {
  const m = typeof html === "string" ? html.match(/"token"\s*:\s*"([A-Za-z0-9._-]+)"/) : null;
  return m ? m[1] : null;
}

/** A Cookie header from Set-Cookie values (name=value pairs only). Exported for tests. */
export function cookieHeader(setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const raw of setCookies) {
    const pair = raw.split(";", 1)[0].trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** Parse one search page. Exported for tests. */
export function parseCsodPage(s: Site, json: unknown): { roles: AtsRole[]; rows: number; total: number | null } {
  const data = (json as { data?: { requisitions?: unknown; totalCount?: unknown } } | null)?.data;
  if (!data || !Array.isArray(data.requisitions)) {
    throw new AtsFetchError("csod: response has no data.requisitions array", VENDOR);
  }
  const roles: AtsRole[] = [];
  for (const r of data.requisitions as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const id = idOf(r.requisitionId);
    const title = inlineText(r.displayJobTitle);
    if (!id || !title || !ID_RE.test(id)) continue;
    const locs = Array.isArray(r.locations)
      ? (r.locations as Record<string, unknown>[]).map((l) => place(l?.city, l?.state, l?.country))
      : [];
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(locs),
      departments: [],
      absoluteUrl: `${origin(s)}/ux/ats/careersite/${s.siteId}/home/requisition/${id}?c=${encodeURIComponent(s.corp)}`,
      jdText: "",
      postedAt: dateOf(str(r.postingEffectiveDate)),
    });
  }
  const total = typeof data.totalCount === "number" && Number.isFinite(data.totalCount) ? data.totalCount : null;
  return { roles, rows: data.requisitions.length, total };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const s = decodeSlug(slug);
  if (!s) throw new AtsFetchError(`csod slug malformed: ${slug}`, VENDOR);
  const home = await vendorFetch(VENDOR, boardUrl(slug), { label: `${slug} home`, headers: { accept: "text/html" } });
  const setCookies = typeof home.headers.getSetCookie === "function" ? home.headers.getSetCookie() : [];
  const cookie = cookieHeader(setCookies);
  let html: string;
  try {
    html = await home.text();
  } catch (e) {
    throw new AtsFetchError(`csod: could not read the ${slug} home page: ${e instanceof Error ? e.message : e}`, VENDOR);
  }
  const token = extractCsodToken(html);
  if (!token) throw new AtsFetchError(`csod: no anonymous token on the ${slug} home page`, VENDOR);

  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(150);
    const json = await vendorJson<unknown>(VENDOR, `${origin(s)}/services/x/career-site/v1/search`, {
      label: `${slug} page ${page}`,
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({
        careerSiteId: s.siteId,
        careerSitePageId: s.siteId,
        pageNumber: page,
        pageSize: PAGE_SIZE,
        cultureId: 1,
        cultureName: "en-US",
        searchText: "",
        states: [],
        countryCodes: [],
        cities: [],
        placeID: "",
        radius: null,
        postingsWithinDays: null,
        customFieldCheckboxKeys: [],
        customFieldDropdowns: [],
        customFieldRadios: [],
      }),
    });
    const { roles: batch, rows, total } = parseCsodPage(s, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    if (rows < PAGE_SIZE || added === 0 || (total !== null && page * PAGE_SIZE >= total)) {
      return roles.slice(0, MAX_ROLES);
    }
    if (roles.length >= MAX_ROLES) break;
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

export const csodAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["linde/20", "turnerconstruction/1"],
  vendor: VENDOR,
  displayName: "Cornerstone",
  parseUrl,
  fetchJobs,
  boardUrl,
};
