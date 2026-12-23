// Oracle Taleo (AZI-298). A Taleo board lives at
//
//   https://<tenant>.taleo.net/careersection/<section>/jobsearch.ftl
//   https://<tenant>.taleo.net/careersection/<section>/jobdetail.ftl?job=<id>
//
// The slug is "<tenant>/<section>". The board is read in two steps:
//
// The posting link uses contestNo (the public requisition number), falling
// back to jobId.
//
//   1. GET the jobsearch.ftl shell. It carries the portal id (`portal=<n>`
//      in a URL, `portal: '<n>'` in script, or a hidden input) and sets the
//      session cookies the REST call expects.
//   2. POST /careersection/rest/jobboard/searchjobs?lang=en&portal=<n> with
//      a JSON search body and `pageNo`. The answer is
//      { requisitionList: [{ contestNo, jobId, column: [...] }],
//        pagingData: { totalCount } }.
//
// `column` holds the section's list columns in its own order (usually title,
// location, posting date). The title is the first column; a column that is a
// JSON array of places, or the first plain text after the title, is the
// location; a column that reads as a date is the posting date.
//
// The list has no JD. fetchRoleDetail reads the JobPosting JSON-LD on the
// jobdetail.ftl page, where Taleo sometimes percent-encodes the description.
//
// Endpoints and the search body learned from career-ops (providers/taleo.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <tenant>.taleo.net is fetched (the tenant is a single DNS
// label), redirects are refused.

import { dateOf, idOf, inlineText, jsonLdJobDescription, sleep, str, vendorFetch, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "taleo";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SECTION_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const JOB_RE = /^[A-Za-z0-9_-]{1,40}$/;
const RESERVED_TENANTS = new Set(["www", "tre", "chp", "static", "api"]);
const PORTAL_RES = [
  /[?&]portal=(\d{3,20})/,
  /portal(?:Id)?['"]?\s*[:=]\s*['"]?(\d{3,20})/i,
  /name=["']portal["'][^>]*value=["'](\d{3,20})["']/i,
];
const PAGE_SIZE_GUESS = 25;
const MAX_PAGES = 20;
const MAX_ROLES = 500;

function origin(tenant: string): string {
  return `https://${tenant}.taleo.net`;
}

function splitSlug(slug: string): { tenant: string; section: string } | null {
  const [tenant, section, ...rest] = slug.split("/");
  if (rest.length || !tenant || !section) return null;
  if (!TENANT_RE.test(tenant) || RESERVED_TENANTS.has(tenant) || !SECTION_RE.test(section)) return null;
  return { tenant, section };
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
  const m = host.match(/^([a-z0-9-]+)\.taleo\.net$/);
  if (!m) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  if (segs[0]?.toLowerCase() !== "careersection") return null;
  const section = segs[1] ?? "";
  if (section.toLowerCase() === "rest") return null;
  const slug = `${m[1]}/${section}`;
  if (!splitSlug(slug)) return null;
  const job = url.searchParams.get("job");
  const jobId = /jobdetail\.ftl$/i.test(url.pathname) && job && JOB_RE.test(job) ? job : null;
  return { slug, jobId };
}

function boardUrl(slug: string): string {
  const p = splitSlug(slug);
  if (!p) return "";
  return `${origin(p.tenant)}/careersection/${encodeURIComponent(p.section)}/jobsearch.ftl?lang=en`;
}

function postingUrl(tenant: string, section: string, id: string): string {
  return `${origin(tenant)}/careersection/${encodeURIComponent(section)}/jobdetail.ftl?job=${encodeURIComponent(id)}&lang=en`;
}

/** The portal id from the jobsearch.ftl shell, or null. Exported for tests. */
export function extractTaleoPortal(html: string): string | null {
  if (typeof html !== "string") return null;
  for (const re of PORTAL_RES) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}

const DATE_LIKE = /^(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9}\.? \d{4})$/;

function locationOf(v: string): string | null {
  const t = v.trim();
  if (t.startsWith("[")) {
    try {
      const arr = JSON.parse(t);
      if (Array.isArray(arr)) {
        const parts = arr.map((x) => inlineText(str(x))).filter(Boolean);
        return parts.length ? [...new Set(parts)].join("; ") : null;
      }
    } catch {
      // fall through to plain text
    }
  }
  return inlineText(t) || null;
}

type TaleoRow = { contestNo?: unknown; jobId?: unknown; column?: unknown };

/** Map one requisitionList row to a role. Exported for tests. */
export function taleoRole(row: TaleoRow, tenant: string, section: string): AtsRole | null {
  const id = idOf(row?.contestNo) || idOf(row?.jobId);
  if (!id || !JOB_RE.test(id)) return null;
  const cols = Array.isArray(row.column) ? row.column.map((c) => (typeof c === "string" ? c : str(c))) : [];
  const title = inlineText(cols[0] ?? "");
  if (!title) return null;
  let location: string | null = null;
  let postedAt: Date | null = null;
  for (const c of cols.slice(1)) {
    const t = c.trim();
    if (!t) continue;
    if (!postedAt && DATE_LIKE.test(t)) {
      postedAt = dateOf(t);
      if (postedAt) continue;
    }
    if (!location) location = locationOf(t);
  }
  return {
    externalRoleId: id,
    title,
    location,
    departments: [],
    absoluteUrl: postingUrl(tenant, section, id),
    jdText: "",
    postedAt,
  };
}

function cookieHeader(res: Response): string {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const list = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
  return list
    .map((c) => c.split(";")[0].trim())
    .filter((c) => /^[^=\s]+=/.test(c))
    .join("; ");
}

function searchBody(pageNo: number): string {
  return JSON.stringify({
    multilineEnabled: false,
    sortingSelection: { sortBySelectionParam: "5", ascendingSortingOrder: "true" },
    fieldData: { fields: { KEYWORD: "", LOCATION: "" }, valid: true },
    filterSelectionParam: { searchFilterSelections: [] },
    advancedSearchFiltersSelectionParam: { searchFilterSelections: [] },
    pageNo,
  });
}

type SearchReply = { requisitionList?: unknown; pagingData?: { totalCount?: unknown } };

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const p = splitSlug(slug);
  if (!p) throw new AtsFetchError(`taleo slug malformed: ${slug}`, VENDOR);
  const base = origin(p.tenant);
  const shell = await vendorFetch(VENDOR, `${base}/careersection/${encodeURIComponent(p.section)}/jobsearch.ftl?lang=en`, {
    label: `${slug} search page`,
    headers: { accept: "text/html" },
  });
  let html: string;
  try {
    html = await shell.text();
  } catch (e) {
    throw new AtsFetchError(`taleo: could not read the ${slug} search page: ${e instanceof Error ? e.message : e}`, VENDOR);
  }
  const portal = extractTaleoPortal(html);
  if (!portal) throw new AtsFetchError(`taleo: no portal id on the ${slug} search page`, VENDOR);
  const cookies = cookieHeader(shell);

  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let total: number | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(250);
    const json = await vendorJson<SearchReply>(
      VENDOR,
      `${base}/careersection/rest/jobboard/searchjobs?lang=en&portal=${encodeURIComponent(portal)}`,
      {
        label: `${slug} page ${page}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-requested-with": "XMLHttpRequest",
          tz: "America/Toronto",
          tzname: "America/Toronto",
          ...(cookies ? { cookie: cookies } : {}),
        },
        body: searchBody(page),
      },
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.requisitionList)) {
      throw new AtsFetchError(`taleo: ${slug} page ${page} has no requisitionList`, VENDOR);
    }
    const t = Number(json.pagingData?.totalCount);
    if (Number.isFinite(t) && t >= 0) total = t;
    let added = 0;
    for (const row of json.requisitionList as TaleoRow[]) {
      const role = taleoRole(row, p.tenant, p.section);
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (added === 0) break;
    if (total !== null && roles.length >= total) break;
    if (total === null && json.requisitionList.length < PAGE_SIZE_GUESS) break;
    if (roles.length >= MAX_ROLES) return markTruncated(roles.slice(0, MAX_ROLES));
    if (page === MAX_PAGES) return markTruncated(roles);
  }
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  const p = splitSlug(parsed.slug);
  if (!p) return null;
  try {
    const res = await vendorFetch(VENDOR, postingUrl(p.tenant, p.section, parsed.jobId), {
      label: `${parsed.slug} posting ${parsed.jobId}`,
      headers: { accept: "text/html" },
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const taleoAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["hca/0hca", "uab/ext"],
  vendor: VENDOR,
  displayName: "Taleo",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
