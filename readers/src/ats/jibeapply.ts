// JibeApply (AZI-298). iCIMS's Jibe career sites on <tenant>.jibeapply.com
// serve a public, no-auth JSON list on the same host:
//
//   GET https://<tenant>.jibeapply.com/api/jobs?limit=100&page=N
//   -> { jobs: [ { data: { title, slug, req_id, full_location, city, state,
//                  country, description?, posted_date?, hiring_organization } } ],
//        totalCount, count }
//
// `limit` sets the page size (the default is 10) and `page` counts in those
// units. Postings live at /jobs/<slug>. Many tenants run Jibe on their own
// branded domain; only *.jibeapply.com is read here, so a branded site is not
// recognised.
//
// Endpoint and paging behaviour learned from career-ops
// (providers/jibeapply.mjs, MIT, (c) 2026 Santiago Fernández de Valderrama);
// see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <tenant>.jibeapply.com is fetched, with redirects refused.

import { dateOf, htmlText, idOf, place, sleep, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "jibeapply";
const SUFFIX = ".jibeapply.com";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(["www", "api", "app", "static", "cdn", "docs", "support", "status"]);
const PAGE_SIZE = 100;
const MAX_PAGES = 3;
const MAX_ROLES = 300;

function validTenant(t: string): boolean {
  return TENANT_RE.test(t) && !RESERVED.has(t);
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
  if (!validTenant(tenant)) return null;
  const m = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/([A-Za-z0-9_-]+)/i);
  return { slug: tenant, jobId: m ? m[1] : null };
}

function boardUrl(slug: string): string {
  return `https://${slug}${SUFFIX}/jobs`;
}

/** Parse one page of /api/jobs. Exported for tests. */
export function parseJibePage(tenant: string, json: unknown): { roles: AtsRole[]; rows: number; total: number | null } {
  const page = (json && typeof json === "object" ? json : {}) as { jobs?: unknown; totalCount?: unknown };
  if (!Array.isArray(page.jobs)) throw new AtsFetchError("jibeapply: response has no jobs array", VENDOR);
  const roles: AtsRole[] = [];
  for (const item of page.jobs as Record<string, unknown>[]) {
    if (!item || typeof item !== "object") continue;
    const d = (item.data && typeof item.data === "object" ? item.data : item) as Record<string, unknown>;
    const title = str(d.title);
    const slug = idOf(d.slug) || idOf(d.req_id);
    if (!title || !slug || !/^[A-Za-z0-9_-]{1,100}$/.test(slug)) continue;
    const location = str(d.full_location) || place(d.city, d.state, d.country);
    const category = Array.isArray(d.categories)
      ? d.categories.map((c) => str((c as { name?: unknown })?.name ?? c)).filter(Boolean)
      : [];
    roles.push({
      externalRoleId: idOf(d.req_id) || slug,
      title,
      location: location || null,
      departments: category.slice(0, 3),
      absoluteUrl: `https://${tenant}${SUFFIX}/jobs/${slug}`,
      jdText: htmlText(d.description),
      postedAt: dateOf(d.posted_date ?? d.create_date),
    });
  }
  const total = typeof page.totalCount === "number" && Number.isFinite(page.totalCount) ? page.totalCount : null;
  return { roles, rows: page.jobs.length, total };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validTenant(slug)) throw new AtsFetchError(`jibeapply tenant malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(200);
    const json = await vendorJson<unknown>(
      VENDOR,
      `https://${slug}${SUFFIX}/api/jobs?limit=${PAGE_SIZE}&page=${page}`,
      { label: `${slug} page ${page}` },
    );
    const { roles: batch, rows, total } = parseJibePage(slug, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    const done = rows < PAGE_SIZE || added === 0 || (total !== null && roles.length >= total);
    if (done) return roles.slice(0, MAX_ROLES);
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

export const jibeapplyAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["mcdonalds", "eaton"],
  vendor: VENDOR,
  displayName: "Jibe (iCIMS)",
  parseUrl,
  fetchJobs,
  boardUrl,
};
