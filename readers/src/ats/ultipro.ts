// UKG Pro Recruiting, formerly UltiPro (AZI-298). A board lives at
//
//   https://recruiting[N].ultipro.(com|ca)/<tenant>/JobBoard/<boardId>
//
// and its page lists openings through a public, no-auth POST on the same host:
//
//   POST .../<tenant>/JobBoard/<boardId>/JobBoardView/LoadSearchResults
//   body { opportunitySearch: { Top, Skip, QueryString, OrderBy, Filters },
//          matchCriteria: { ...empty } }
//   -> { opportunities: [ { Id, Title, Locations: [ { Address: { City,
//          State: { Code } }, LocalizedName } ], PostedDate,
//          BriefDescription } ], totalCount }
//
// The list only carries a teaser, so the JD comes from the posting page
// (.../OpportunityDetail?opportunityId=<id>), whose HTML embeds the posting as
// `CandidateOpportunityDetail({...})`; fetchRoleDetail reads its Description.
//
// The slug is "<host>/<tenant>/<boardId>" because tenants are spread across
// several hosts.
//
// Endpoints and payloads learned from career-ops (providers/ultipro.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md. This
// is a fresh implementation.
//
// SSRF: only recruiting[N].ultipro.(com|ca) is fetched, redirects refused.

import { dateOf, htmlText, idOf, joinLocations, place, sleep, str, vendorJson, vendorText } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "ultipro";
const HOST_RE = /^recruiting\d{0,2}\.ultipro\.(?:com|ca)$/;
const TENANT_RE = /^[A-Za-z0-9]{2,40}$/;
const BOARD_RE = /^[A-Za-z0-9-]{8,64}$/;
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
const MAX_ROLES = 500;

type Board = { host: string; tenant: string; boardId: string };

function decodeSlug(slug: string): Board | null {
  const [host, tenant, boardId, ...rest] = slug.split("/");
  if (rest.length || !host || !HOST_RE.test(host) || !TENANT_RE.test(tenant ?? "") || !BOARD_RE.test(boardId ?? "")) {
    return null;
  }
  return { host, tenant, boardId };
}

function base(b: Board): string {
  return `https://${b.host}/${b.tenant}/JobBoard/${b.boardId}`;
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
  const m = url.pathname.match(/^\/([^/]+)\/JobBoard\/([^/]+)/i);
  if (!m) return null;
  const slug = `${host}/${m[1]}/${m[2]}`;
  if (!decodeSlug(slug)) return null;
  const id = url.searchParams.get("opportunityId");
  return { slug, jobId: id && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null };
}

function boardUrl(slug: string): string {
  const b = decodeSlug(slug);
  return b ? base(b) : `https://recruiting.ultipro.com/${slug}`;
}

function searchBody(skip: number) {
  return {
    opportunitySearch: {
      Top: PAGE_SIZE,
      Skip: skip,
      QueryString: "",
      OrderBy: [{ Value: "postedDateDesc", PropertyName: "PostedDate", Ascending: false }],
      Filters: [],
    },
    matchCriteria: {
      PreferredJobs: [],
      Educations: [],
      LicenseAndCertifications: [],
      Skills: [],
      hasNoLicenses: false,
      SkippedSkills: [],
    },
  };
}

/** Parse one LoadSearchResults page. Exported for tests. */
export function parseUltiproPage(b: Board, json: unknown): { roles: AtsRole[]; rows: number; total: number | null } {
  const page = (json && typeof json === "object" ? json : {}) as { opportunities?: unknown; totalCount?: unknown };
  if (!Array.isArray(page.opportunities)) {
    throw new AtsFetchError("ultipro: response has no opportunities array", VENDOR);
  }
  const roles: AtsRole[] = [];
  for (const o of page.opportunities as Record<string, unknown>[]) {
    if (!o || typeof o !== "object") continue;
    const id = idOf(o.Id);
    const title = str(o.Title);
    if (!id || !title || !/^[A-Za-z0-9-]{1,64}$/.test(id)) continue;
    const locs = Array.isArray(o.Locations)
      ? (o.Locations as Record<string, unknown>[]).map((l) => {
          const a = (l?.Address ?? {}) as { City?: unknown; State?: { Code?: unknown } };
          return place(a.City, a.State?.Code) || str(l?.LocalizedName);
        })
      : [];
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(locs),
      departments: [],
      absoluteUrl: `${base(b)}/OpportunityDetail?opportunityId=${id}`,
      jdText: "",
      postedAt: dateOf(o.PostedDate),
    });
  }
  const total = typeof page.totalCount === "number" && Number.isFinite(page.totalCount) ? page.totalCount : null;
  return { roles, rows: page.opportunities.length, total };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const b = decodeSlug(slug);
  if (!b) throw new AtsFetchError(`ultipro slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let skip = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(250);
    const json = await vendorJson<unknown>(VENDOR, `${base(b)}/JobBoardView/LoadSearchResults`, {
      label: `${b.tenant} page ${page + 1}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(searchBody(skip)),
    });
    const { roles: batch, rows, total } = parseUltiproPage(b, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    skip += rows;
    if (rows < PAGE_SIZE || added === 0 || (total !== null && skip >= total)) return roles.slice(0, MAX_ROLES);
    if (roles.length >= MAX_ROLES) break;
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

/**
 * The object passed to `CandidateOpportunityDetail(` in a posting page, read
 * with a string-aware brace walk. Exported for tests.
 */
export function extractOpportunityDetail(html: string): Record<string, unknown> | null {
  if (typeof html !== "string") return null;
  const at = html.indexOf("CandidateOpportunityDetail(");
  if (at === -1) return null;
  const start = html.indexOf("{", at);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        const v = JSON.parse(html.slice(start, i + 1)) as unknown;
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  const b = parsed && decodeSlug(parsed.slug);
  if (!parsed?.jobId || !b) return null;
  try {
    const html = await vendorText(VENDOR, `${base(b)}/OpportunityDetail?opportunityId=${parsed.jobId}`, {
      label: `${b.tenant} posting ${parsed.jobId}`,
      headers: { accept: "text/html" },
    });
    const detail = extractOpportunityDetail(html);
    if (!detail || idOf(detail.Id).toLowerCase() !== parsed.jobId.toLowerCase()) return null;
    const jdText = htmlText(detail.Description);
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const ultiproAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: [
    "recruiting.ultipro.com/OCE1003OCNS/758136e3-00bb-455c-a999-27d98172635d",
    "recruiting2.ultipro.com/BRO1018BRACA/a06992cf-10e7-4e24-8932-26d607a3049e",
  ],
  vendor: VENDOR,
  displayName: "UKG Pro",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
