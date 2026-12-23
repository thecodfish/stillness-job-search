// Trakstar Hire, formerly Recruiterbox (AZI-298). A board lives at
//
//   https://<client>.hire.trakstar.com[/jobs/<id>/]
//   https://<client>.recruiterbox.com[/jobs/<id>/]   (legacy host)
//
// The slug is the client name. Openings come from the public widget API:
//
//   GET https://jsapi.recruiterbox.com/v1/openings?client_name=<client>
//       &limit=100&offset=<n>
//   { meta: { total | total_count }, objects: [{ id, title, description,
//     location: { city, state, country }, allows_remote, hosted_url }] }
//
// The list carries the JD, so no detail fetch is needed. It has no posting
// date. An unknown client answers 400, which is not read as a dead board
// (vendorFetch never passes 400 through).
//
// Endpoint and payload learned from career-ops (providers/trakstar.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only jsapi.recruiterbox.com is fetched, redirects refused. The client
// name is only ever a query value.

import { htmlText, httpsUrl, idOf, inlineText, place, sleep, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "trakstar";
const API = "https://jsapi.recruiterbox.com/v1/openings";
const CLIENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(["www", "app", "api", "jsapi", "help", "support", "static", "status", "blog"]);
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_ROLES = 1000;

function validClient(c: string): boolean {
  return CLIENT_RE.test(c) && !RESERVED.has(c);
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.(?:hire\.trakstar\.com|recruiterbox\.com)$/);
  if (!m || !validClient(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "jobs" && /^[A-Za-z0-9_-]{1,40}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}

function boardUrl(slug: string): string {
  return `https://${slug}.hire.trakstar.com/`;
}

type Opening = {
  id?: unknown;
  title?: unknown;
  description?: unknown;
  location?: { city?: unknown; state?: unknown; country?: unknown } | null;
  allows_remote?: unknown;
  hosted_url?: unknown;
};

/** Map one opening to a role. Exported for tests. */
export function trakstarRole(o: Opening, client: string): AtsRole | null {
  const id = idOf(o?.id);
  const title = inlineText(o?.title);
  if (!id || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !title) return null;
  const onTenant = (h: string) => h === `${client}.hire.trakstar.com` || h === `${client}.recruiterbox.com`;
  const link = httpsUrl(o.hosted_url, onTenant) ?? `https://${client}.hire.trakstar.com/jobs/${encodeURIComponent(id)}/`;
  const loc = o.location && typeof o.location === "object" ? place(o.location.city, o.location.state, o.location.country) : "";
  const remote = o.allows_remote === true;
  const location = remote ? (loc ? `${loc} (Remote)` : "Remote") : loc || null;
  return {
    externalRoleId: id,
    title,
    location,
    departments: [],
    absoluteUrl: link,
    jdText: htmlText(o.description),
    postedAt: null,
  };
}

type Reply = { meta?: { total?: unknown; total_count?: unknown }; objects?: unknown };

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validClient(slug)) throw new AtsFetchError(`trakstar slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(200);
    const offset = page * PAGE_SIZE;
    const json = await vendorJson<Reply>(
      VENDOR,
      `${API}?client_name=${encodeURIComponent(slug)}&limit=${PAGE_SIZE}&offset=${offset}`,
      { label: `${slug} offset ${offset}` },
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.objects)) {
      throw new AtsFetchError(`trakstar: ${slug} answer has no objects list`, VENDOR);
    }
    const rawTotal = json.meta?.total ?? json.meta?.total_count;
    const total = Number.isFinite(Number(rawTotal)) ? Number(rawTotal) : null;
    let added = 0;
    for (const o of json.objects as Opening[]) {
      const role = trakstarRole(o, slug);
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (added === 0 || json.objects.length < PAGE_SIZE) break;
    if (total !== null && offset + PAGE_SIZE >= total) break;
    if (roles.length >= MAX_ROLES || page === MAX_PAGES - 1) return markTruncated(roles.slice(0, MAX_ROLES));
  }
  return roles;
}

export const trakstarAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["whatfix101", "midea"],
  vendor: VENDOR,
  displayName: "Trakstar Hire",
  parseUrl,
  fetchJobs,
  boardUrl,
};
