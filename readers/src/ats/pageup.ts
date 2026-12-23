// PageUp (AZI-300). Universities, banks and public employers on the vendor
// host, one tenant per path:
//
//   https://careers.pageuppeople.com/<tenant>/<site>/<lang>/listing/
//
// <tenant> is numeric, <site> is the careers-site key (usually cw) and
// <lang> the locale (en, en-us, zh-c). The listing is a server-rendered
// table, paged with ?page=N&page-items=100. Its columns are each tenant's
// own choice; the one constant is the posting anchor
//
//   <a class="job-link" href="/<tenant>/<site>/<lang>/job/<id>/<slug>">Title</a>
//
// inside <tbody id="search-results-content">, so that is all this reads (the
// same page repeats postings in a hidden "recent jobs" block outside it). No
// column is reliably a location or posting date. A "More Jobs" link
// (class more-link) after the table marks another page.
//
// A tenant's branded domain is not claimed: a hostname can't identify
// PageUp. fetchRoleDetail reads the posting page's JobPosting JSON-LD for the
// few roles that get scored.
//
// The slug is "<tenant>/<site>/<lang>".
//
// Endpoint and markup learned from career-ops (providers/pageup.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only careers.pageuppeople.com is fetched, redirects refused. Posting
// links must be on the same tenant and site.

import {
  decodeEntities,
  inlineText,
  jsonLdJobDescription,
  sleep,
  vendorFetch,
  vendorText,
} from "./http-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "pageup";
const ORIGIN = "https://careers.pageuppeople.com";
const HOST = "careers.pageuppeople.com";
const SLUG_RE = /^(\d{1,8})\/([a-z0-9_-]{1,32})\/([a-z]{2,3}(?:-[a-z0-9]{1,8})?)$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const PAGE_DELAY_MS = 250;

type Tenant = { tenant: string; site: string; lang: string };

/** The slug's parts, or null. Exported for tests. */
export function pageupTenant(slug: string): Tenant | null {
  const m = SLUG_RE.exec(slug);
  return m ? { tenant: m[1], site: m[2], lang: m[3] } : null;
}

const prefix = (t: Tenant) => `${ORIGIN}/${t.tenant}/${t.site}/${t.lang}`;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST) return null;
  const segs = url.pathname.split("/").filter(Boolean).map((s) => s.toLowerCase());
  const slug = segs.slice(0, 3).join("/");
  if (!pageupTenant(slug)) return null;
  const id = segs[3] === "job" && /^\d{1,12}$/.test(segs[4] ?? "") ? segs[4] : null;
  return { slug, jobId: id };
}

function boardUrl(slug: string): string {
  const t = pageupTenant(slug);
  return t ? `${prefix(t)}/listing/` : "";
}

/** Parse one listing page. Exported for tests. */
export function parsePageupListing(
  html: string,
  t: Tenant,
): { roles: AtsRole[]; links: number; hasMore: boolean } {
  const open = /<tbody\b[^<>]*\bid=["']search-results-content["'][^<>]*>/i.exec(html);
  if (!open) {
    throw new AtsFetchError(
      `pageup: ${t.tenant} listing has no results table`,
      VENDOR,
    );
  }
  const start = open.index + open[0].length;
  const close = html.slice(start).search(/<\/tbody\s*>/i);
  const end = close === -1 ? html.length : start + close;
  // A tenant can leave commented-out copies of rows in the table.
  const body = html.slice(start, end).replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let links = 0;
  for (const m of body.matchAll(/<a\b([^<>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = m[1];
    const cls = /(?:^|\s)class=["']([^"'<>]*)["']/i.exec(attrs)?.[1] ?? "";
    if (!cls.split(/\s+/).includes("job-link")) continue;
    links++;
    const href = /(?:^|\s)href=["']([^"'<>]*)["']/i.exec(attrs)?.[1];
    if (!href) continue;
    let url: URL;
    try {
      url = new URL(decodeEntities(href), ORIGIN);
    } catch {
      continue;
    }
    const p = url.origin === ORIGIN
      ? /^\/(\d+)\/([A-Za-z0-9_-]+)\/[^/]+\/job\/(\d{1,12})(?:\/|$)/.exec(url.pathname)
      : null;
    if (!p || p[1] !== t.tenant || p[2].toLowerCase() !== t.site) continue;
    const title = inlineText(m[2]);
    if (!title || seen.has(p[3])) continue;
    seen.add(p[3]);
    roles.push({
      externalRoleId: p[3],
      title,
      location: null,
      departments: [],
      // Rebuilt from the id alone: the slug after it follows the title.
      absoluteUrl: `${prefix(t)}/job/${p[3]}`,
      jdText: "",
      postedAt: null,
    });
  }
  if (roles.length === 0 && (links > 0 || /\/job\/\d/.test(body))) {
    throw new AtsFetchError(
      `pageup: ${t.tenant} listing has postings but none could be read`,
      VENDOR,
    );
  }
  const tail = html.slice(end);
  const hasMore = /<a\b[^<>]*class=["'][^"'<>]*\bmore-link\b/i.test(tail);
  return { roles, links, hasMore };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const t = pageupTenant(slug);
  if (!t) throw new AtsFetchError(`pageup slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(PAGE_DELAY_MS);
    const html = await vendorText(
      VENDOR,
      `${prefix(t)}/listing/?page=${page}&page-items=${PAGE_SIZE}`,
      { label: `${slug} page ${page}`, headers: { accept: "text/html" } },
    );
    const parsed = parsePageupListing(html, t);
    let fresh = 0;
    for (const r of parsed.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      fresh++;
    }
    // Both signals are needed: a tenant that caps page-items below 100
    // still shows a More Jobs link.
    if (fresh === 0 || (!parsed.hasMore && parsed.links < PAGE_SIZE)) return roles;
  }
  return markTruncated(roles);
}

async function fetchRoleDetail(
  absoluteUrl: string,
): Promise<{ jdText: string } | null> {
  const parts = parseUrl(absoluteUrl);
  const t = parts ? pageupTenant(parts.slug) : null;
  if (!t || !parts?.jobId) return null;
  try {
    const res = await vendorFetch(VENDOR, `${prefix(t)}/job/${parts.jobId}`, {
      label: "posting",
      headers: { accept: "text/html" },
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const pageupAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["932/cw/en", "1216/cw/en-us"],
  vendor: VENDOR,
  displayName: "PageUp",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
