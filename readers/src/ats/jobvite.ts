// Jobvite (AZI-298). A Jobvite board lives at
//
//   https://jobs.jobvite.com/<slug>[/job/<id>]
//
// (some tenants sit under /careers/<slug>). The old JSON API on that host is
// retired, so the board is read in two steps:
//
//   1. GET https://jobs.jobvite.com/<slug>?fr=true&nl=1
//      The page's inline script carries the tenant's opaque id as
//      `companyEId: '<eid>'`.
//   2. GET https://app.jobvite.com/CompanyJobs/Xml.aspx?c=<eid>
//      <result><job><id/><title/><category/><location/><date>M/D/YYYY</date>
//        <detail-url/><apply-url/><description/></job>...</result>
//
// One posting appears as several <job> rows that share a detail URL and differ
// only in <location>; those are merged. The feed carries the full JD in
// <description>, so no detail fetch is needed. A board with no openings
// answers the feed with a redirect to a "NoJobs" page, read here as empty.
//
// Endpoints, the eId scrape and the empty-board redirect learned from
// career-ops (providers/jobvite.mjs, MIT, (c) 2026 Santiago Fernández de
// Valderrama); see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only jobs.jobvite.com and app.jobvite.com are fetched, redirects are
// never followed, and the eId is only ever a query value. Posting links may
// sit on a tenant's own domain; they are stored, never fetched.

import { dateOf, htmlText, httpsUrl, inlineText, joinLocations, str, vendorFetch, vendorText } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "jobvite";
const BOARD_HOSTS = new Set(["jobs.jobvite.com", "careers.jobvite.com"]);
const SLUG_RE = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
const EID_RE = /companyEId\s*[:=]\s*['"]([A-Za-z0-9_-]{4,40})['"]/;
const RESERVED = new Set(["api", "careers", "search", "jobs", "job", "companyjobs", "static", "assets"]);
const FEED_TIMEOUT_MS = 45000;
const MAX_ROLES = 1000;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  if (segs[0]?.toLowerCase() === "careers") segs.shift();
  const slug = segs[0]?.toLowerCase() ?? "";
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) return null;
  const jobId = segs[1]?.toLowerCase() === "job" && /^[A-Za-z0-9]{2,40}$/.test(segs[2] ?? "") ? segs[2] : null;
  return { slug, jobId };
}

function boardUrl(slug: string): string {
  return `https://jobs.jobvite.com/${encodeURIComponent(slug)}`;
}

/** The tenant's companyEId from the board page, or null. Exported for tests. */
export function extractJobviteEid(html: string): string | null {
  const m = typeof html === "string" ? html.match(EID_RE) : null;
  return m ? m[1] : null;
}

/** One tag's text inside a <job> block, CDATA unwrapped. */
function tag(block: string, name: string): string {
  const open = `<${name}>`;
  const start = block.indexOf(open);
  if (start === -1) return "";
  const from = start + open.length;
  const end = block.indexOf(`</${name}>`, from);
  if (end === -1) return "";
  let v = block.slice(from, end).trim();
  if (v.startsWith("<![CDATA[") && v.endsWith("]]>")) v = v.slice(9, -3);
  return v.trim();
}

function postingLink(raw: string): string | null {
  const v = inlineText(raw);
  if (!v) return null;
  return httpsUrl(v.replace(/^http:\/\//i, "https://"));
}

/** Parse the CompanyJobs XML feed. Exported for tests. */
export function parseJobviteXml(xml: string): AtsRole[] {
  if (typeof xml !== "string") throw new AtsFetchError("jobvite: feed is not text", VENDOR);
  if (!xml.includes("<result")) throw new AtsFetchError("jobvite: feed has no <result> element", VENDOR);
  const roles: AtsRole[] = [];
  const locations = new Map<string, string[]>();
  let cursor = 0;
  for (;;) {
    const start = xml.indexOf("<job>", cursor);
    if (start === -1) break;
    const end = xml.indexOf("</job>", start + 5);
    if (end === -1) break;
    cursor = end + 6;
    const block = xml.slice(start + 5, end);
    const title = inlineText(tag(block, "title"));
    const link = postingLink(tag(block, "detail-url")) ?? postingLink(tag(block, "apply-url"));
    if (!title || !link) continue;
    const location = inlineText(tag(block, "location"));
    const seen = locations.get(link);
    if (seen) {
      if (location) seen.push(location);
      continue;
    }
    locations.set(link, location ? [location] : []);
    const category = inlineText(tag(block, "category"));
    roles.push({
      externalRoleId: str(tag(block, "id")) || link,
      title,
      location: null,
      departments: category ? [category] : [],
      absoluteUrl: link,
      jdText: htmlText(tag(block, "description")),
      postedAt: dateOf(inlineText(tag(block, "date"))),
    });
  }
  for (const r of roles) r.location = joinLocations(locations.get(r.absoluteUrl) ?? []);
  return roles;
}

function isEmptyBoardRedirect(res: Response): boolean {
  const loc = res.headers.get("location") ?? "";
  try {
    const u = new URL(loc, "https://app.jobvite.com/");
    return u.hostname.endsWith("jobvite.com") && /nojobs/i.test(u.pathname);
  } catch {
    return false;
  }
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!SLUG_RE.test(slug) || RESERVED.has(slug)) throw new AtsFetchError(`jobvite slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(VENDOR, `https://jobs.jobvite.com/${encodeURIComponent(slug)}?fr=true&nl=1`, {
    label: `${slug} board page`,
    headers: { accept: "text/html" },
  });
  const eid = extractJobviteEid(html);
  if (!eid) throw new AtsFetchError(`jobvite: no companyEId on the ${slug} board page`, VENDOR);
  const res = await vendorFetch(VENDOR, `https://app.jobvite.com/CompanyJobs/Xml.aspx?c=${encodeURIComponent(eid)}`, {
    label: `${slug} feed`,
    timeoutMs: FEED_TIMEOUT_MS,
    returnRedirects: true,
  });
  if (res.status >= 300 && res.status < 400) {
    if (isEmptyBoardRedirect(res)) return [];
    throw new AtsFetchError(`jobvite redirected the ${slug} feed (${res.status})`, VENDOR);
  }
  let xml: string;
  try {
    xml = await res.text();
  } catch (e) {
    throw new AtsFetchError(`jobvite: could not read the ${slug} feed: ${e instanceof Error ? e.message : e}`, VENDOR);
  }
  const roles = parseJobviteXml(xml);
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

export const jobviteAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["tylertech", "carfax"],
  vendor: VENDOR,
  displayName: "Jobvite",
  parseUrl,
  fetchJobs,
  boardUrl,
};
