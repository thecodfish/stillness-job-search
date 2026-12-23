// Dover (AZI-298). A Dover careers page has one of two public forms:
//
//   https://app.dover.com/<Company>/careers/<board-uuid>   slug "<Company>/<uuid>"
//                                       (Company kept percent-encoded, as in the URL)
//   https://app.dover.com/jobs/<slug>                      slug "<slug>"
//
// The page reads a public, no-auth list (Django REST pagination):
//
//   GET https://app.dover.com/api/v1/careers-page/<board-uuid>/jobs?limit=300&offset=N
//   -> { count, next, results: [ { id, title, locations: [ { location_type,
//        location_option: { display_name }, name, is_primary } ],
//        workplace_type, is_published, is_sample } ] }
//
// The /jobs/<slug> form has no board id, so it is resolved first with
//
//   GET https://app.dover.com/api/v1/careers-page-slug/<slug> -> { id, name }
//
// The list has no JD and no posting date, so Dover roles are listed but not
// scored. Posting links are Dover's apply pages, /apply/<Company>/<job-id>.
//
// Endpoints and payload shape learned from career-ops (providers/dover.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only app.dover.com is fetched, with ids and slugs checked before they
// go into a path.

import { joinLocations, sleep, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "dover";
const HOST = "app.dover.com";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
// The company segment as it appears in the URL, percent-encoded ("Acme%20Co").
const COMPANY_RE = /^(?:[A-Za-z0-9_~-]|%[0-9A-Fa-f]{2})(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2}){0,149}$/;
// Dover paths that are not a company segment.
const RESERVED = new Set(["api", "apply", "jobs", "login", "signup", "app", "static", "next"]);
const PAGE_SIZE = 300;
const MAX_PAGES = 2;
const MAX_ROLES = 300;

type Board = { company: string; board: string } | { slug: string };

function readSlug(slug: string): Board | null {
  const parts = slug.split("/");
  if (parts.length === 2) {
    const [company, board] = parts;
    if (!COMPANY_RE.test(company) || RESERVED.has(company.toLowerCase()) || !UUID_RE.test(board)) return null;
    return { company, board: board.toLowerCase() };
  }
  if (parts.length === 1 && SLUG_RE.test(parts[0])) return { slug: parts[0] };
  return null;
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
  const [a, b, c] = url.pathname.split("/").filter(Boolean);
  let slug: string | null = null;
  if (a && b === "careers" && c) slug = `${a}/${c.toLowerCase()}`;
  else if (a === "jobs" && b) slug = b;
  if (!slug || !readSlug(slug)) return null;
  return { slug, jobId: null };
}

function boardUrl(slug: string): string {
  const b = readSlug(slug);
  if (b && "board" in b) return `https://${HOST}/${b.company}/careers/${b.board}`;
  return `https://${HOST}/jobs/${encodeURIComponent(slug)}`;
}

function formatLocation(loc: Record<string, unknown>): string {
  const option = (loc.location_option && typeof loc.location_option === "object" ? loc.location_option : {}) as Record<
    string,
    unknown
  >;
  const where = str(option.display_name) || str(loc.name);
  const type = str(loc.location_type).toUpperCase();
  if (type === "REMOTE") return where ? `Remote (${where})` : "Remote";
  if (type === "HYBRID") return where ? `${where} (Hybrid)` : "Hybrid";
  return where;
}

/** Parse one page of the careers-page jobs list. Exported for tests. */
export function parseDoverPage(
  json: unknown,
  companySegment: string,
): { roles: AtsRole[]; rows: number; hasNext: boolean } {
  const page = (json && typeof json === "object" ? json : {}) as { results?: unknown; next?: unknown };
  if (!Array.isArray(page.results)) throw new AtsFetchError("dover: response has no results array", VENDOR);
  const roles: AtsRole[] = [];
  for (const j of page.results as Record<string, unknown>[]) {
    if (!j || typeof j !== "object") continue;
    if (j.is_published === false || j.is_sample === true) continue;
    const title = str(j.title);
    const id = typeof j.id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(j.id) ? j.id : "";
    if (!title || !id) continue;
    const locs = (Array.isArray(j.locations) ? [...j.locations] : []).filter(
      (l): l is Record<string, unknown> => !!l && typeof l === "object",
    );
    locs.sort((x, y) => Number(Boolean(y.is_primary)) - Number(Boolean(x.is_primary)));
    let location = joinLocations(locs.map(formatLocation));
    if (!location && str(j.workplace_type).toUpperCase() === "REMOTE") location = "Remote";
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: `https://${HOST}/apply/${companySegment}/${id}`,
      jdText: "",
      postedAt: null,
    });
  }
  return { roles, rows: page.results.length, hasNext: typeof page.next === "string" && page.next !== "" };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const b = readSlug(slug);
  if (!b) throw new AtsFetchError(`dover slug malformed: ${slug}`, VENDOR);
  let boardId: string;
  let company: string;
  if ("board" in b) {
    boardId = b.board;
    company = b.company;
  } else {
    const lookup = await vendorJson<{ id?: unknown; name?: unknown }>(
      VENDOR,
      `https://${HOST}/api/v1/careers-page-slug/${encodeURIComponent(b.slug)}`,
      { label: `${b.slug} lookup` },
    );
    const id = typeof lookup?.id === "string" ? lookup.id.trim() : "";
    if (!UUID_RE.test(id)) throw new AtsFetchError(`dover: slug ${b.slug} did not resolve to a board`, VENDOR);
    boardId = id.toLowerCase();
    company = str(lookup.name) || b.slug;
  }
  // A board-id slug already holds the URL-encoded segment; a looked-up name
  // is plain text.
  const companySegment = "board" in b ? company : encodeURIComponent(company);
  const roles: AtsRole[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(200);
    const json = await vendorJson<unknown>(
      VENDOR,
      `https://${HOST}/api/v1/careers-page/${boardId}/jobs?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
      { label: `${slug} page ${page + 1}` },
    );
    const { roles: batch, rows, hasNext } = parseDoverPage(json, companySegment);
    roles.push(...batch);
    if (rows < PAGE_SIZE || !hasNext) return roles.slice(0, MAX_ROLES);
    if (roles.length >= MAX_ROLES) break;
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

export const doverAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["dover", "mixrank"],
  vendor: VENDOR,
  displayName: "Dover",
  parseUrl,
  fetchJobs,
  boardUrl,
};
