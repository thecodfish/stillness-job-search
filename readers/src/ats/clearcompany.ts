// ClearCompany (AZI-298). A tenant's career site embeds ClearCompany's
// widget, which names the site by a GUID:
//
//   https://careers-content.clearcompany.com/js/v1/career-site.js?siteId=<guid>
//   https://careers-api.clearcompany.com/v1/<guid>
//
// The slug is that GUID (lowercased). Openings come from:
//
//   GET https://careers-api.clearcompany.com/v1/<guid>?pageIndex=<n>&pageSize=100
//   { results: [{ id, userDefinedId, positionTitle, description, postedDate,
//     openDate, location, locations: [{ city, subdivision, country,
//     isRemote }], applyLink }], totalCount }
//
// pageIndex is zero-based. A short page is not the end (the API sometimes
// answers fewer than asked mid-board); paging stops on an empty page, a page
// with nothing new, or once totalCount is reached. The list carries the JD.
//
// Endpoint and payload learned from career-ops (providers/clearcompany.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only careers-api.clearcompany.com is fetched, redirects refused. The
// GUID is checked before it goes into the path. Apply links may sit on a
// tenant's own domain; they are stored, never fetched.

import { dateOf, htmlText, httpsUrl, idOf, inlineText, joinLocations, place, sleep, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "clearcompany";
const API = "https://careers-api.clearcompany.com/v1";
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_ROLES = 1000;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  let guid = "";
  if (host === "careers-api.clearcompany.com") {
    const segs = url.pathname.split("/").filter(Boolean);
    if (segs[0] === "v1") guid = segs[1] ?? "";
  } else if (host === "careers-content.clearcompany.com") {
    guid = url.searchParams.get("siteId") ?? "";
  } else {
    return null;
  }
  guid = guid.toLowerCase();
  return GUID_RE.test(guid) ? { slug: guid, jobId: null } : null;
}

function boardUrl(slug: string): string {
  return `https://careers-content.clearcompany.com/js/v1/career-site.js?siteId=${encodeURIComponent(slug)}`;
}

type CcLocation = { city?: unknown; subdivision?: unknown; country?: unknown; isRemote?: unknown };
type CcResult = {
  id?: unknown;
  userDefinedId?: unknown;
  positionTitle?: unknown;
  description?: unknown;
  postedDate?: unknown;
  openDate?: unknown;
  location?: unknown;
  locations?: unknown;
  applyLink?: unknown;
};

/** Map one result to a role, or null when it has no usable link. Exported for tests. */
export function clearCompanyRole(r: CcResult): AtsRole | null {
  const id = idOf(r?.id) || idOf(r?.userDefinedId);
  const title = inlineText(r?.positionTitle);
  const link = httpsUrl(r?.applyLink);
  if (!id || !title || !link) return null;
  const locs: string[] = [];
  if (Array.isArray(r.locations)) {
    for (const l of r.locations as CcLocation[]) {
      if (!l || typeof l !== "object") continue;
      const p = place(l.city, l.subdivision, l.country);
      if (l.isRemote === true) locs.push(p ? `${p} (Remote)` : "Remote");
      else if (p) locs.push(p);
    }
  }
  if (!locs.length) {
    const flat = typeof r.location === "string" ? inlineText(r.location) : "";
    if (flat) locs.push(flat);
  }
  return {
    externalRoleId: id,
    title,
    location: joinLocations(locs),
    departments: [],
    absoluteUrl: link,
    jdText: htmlText(r.description),
    postedAt: dateOf(r.postedDate) ?? dateOf(r.openDate),
  };
}

type Reply = { results?: unknown; totalCount?: unknown };

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!GUID_RE.test(slug)) throw new AtsFetchError(`clearcompany slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(200);
    const json = await vendorJson<Reply>(
      VENDOR,
      `${API}/${slug}?pageIndex=${page}&pageSize=${PAGE_SIZE}`,
      { label: `${slug} page ${page}` },
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.results)) {
      throw new AtsFetchError(`clearcompany: ${slug} page ${page} has no results list`, VENDOR);
    }
    const total = Number.isFinite(Number(json.totalCount)) ? Number(json.totalCount) : null;
    let added = 0;
    for (const r of json.results as CcResult[]) {
      const role = clearCompanyRole(r);
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (json.results.length === 0 || added === 0) break;
    if (total !== null && roles.length >= total) break;
    if (roles.length >= MAX_ROLES || page === MAX_PAGES - 1) return markTruncated(roles.slice(0, MAX_ROLES));
  }
  return roles;
}

export const clearcompanyAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["4090ca43-87fc-97bf-a110-ae2c8b2780e3", "4361bb05-661a-244a-5a08-a2c460c6ef26"],
  vendor: VENDOR,
  displayName: "ClearCompany",
  parseUrl,
  fetchJobs,
  boardUrl,
};
