// NEOGOV (AZI-300). Cities, counties, school districts and community
// colleges post on two shared hosts, one agency per path:
//
//   https://www.governmentjobs.com/careers/<agency>[/<folder>]
//   https://www.schooljobs.com/careers/<agency>[/<folder>]
//
// The careers page is an app, but it loads its list from a plain HTML
// endpoint, ten postings a page, newest first:
//
//   GET /careers/home/index?agency=<agency>[&departmentFolder=<folder>]
//       &sort=PostingDate&isDescendingSort=true&page=<n>
//   <li class="list-item"> <a class="item-details-link"
//     href="/careers/<agency>/[<folder>/]jobs/<id>/<slug>">Title</a>
//     <ul class="list-meta"><li>Location</li>…</ul> </li>
//
// An optional <folder> is a custom careers page (say, faculty positions) and
// scopes the list to it. An unknown agency is answered with a redirect, which
// vendorFetch refuses, so it fails loudly instead of reading as empty.
//
// The list carries no description. fetchRoleDetail reads the posting page's
// JobPosting JSON-LD for the few roles that get scored.
//
// The slug is "<site>/<agency>[/<folder>]", site being governmentjobs or
// schooljobs.
//
// Endpoint and markup learned from career-ops (providers/neogov.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only www.governmentjobs.com and www.schooljobs.com are fetched,
// redirects refused. Posting links must stay on the same host under
// /careers/.../jobs/<id>.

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

const VENDOR = "neogov";
const SITES = ["governmentjobs", "schooljobs"] as const;
type Site = (typeof SITES)[number];
const SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PAGE_SIZE = 10;
const MAX_PAGES = 40;
const PAGE_DELAY_MS = 200;

type Target = { site: Site; agency: string; folder: string };

const isSite = (s: string): s is Site => (SITES as readonly string[]).includes(s);
const originOf = (site: Site) => `https://www.${site}.com`;

function siteOfHost(host: string): Site | null {
  const h = host.toLowerCase().replace(/^www\./, "");
  const m = h.match(/^(governmentjobs|schooljobs)\.com$/);
  return m && isSite(m[1]) ? m[1] : null;
}

/** "<site>/<agency>[/<folder>]" back to its parts, or null. Exported for tests. */
export function neogovTarget(slug: string): Target | null {
  const [site, agency, folder = "", ...rest] = slug.split("/");
  if (rest.length || !isSite(site) || !SEGMENT_RE.test(agency ?? "")) return null;
  if (agency === "home" || (folder && (!SEGMENT_RE.test(folder) || folder === "jobs")))
    return null;
  return { site, agency, folder };
}

const slugOf = (t: Target) =>
  [t.site, t.agency, t.folder].filter(Boolean).join("/");

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const site = siteOfHost(url.hostname);
  if (!site) return null;
  const segs = url.pathname
    .split("/")
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (segs[0] !== "careers") return null;
  const agency = segs[1] ?? "";
  // /careers/<agency>/jobs/<id>/… or /careers/<agency>/<folder>[/jobs/<id>/…]
  const folder = segs[2] && segs[2] !== "jobs" ? segs[2] : "";
  const jobsAt = segs.indexOf("jobs", 2);
  const id = jobsAt > 0 ? segs[jobsAt + 1] : undefined;
  const target = neogovTarget(slugOf({ site, agency, folder }));
  if (!target) return null;
  return {
    slug: slugOf(target),
    jobId: id && /^\d{1,12}$/.test(id) ? id : null,
  };
}

function boardUrl(slug: string): string {
  const t = neogovTarget(slug);
  return t
    ? `${originOf(t.site)}/careers/${t.agency}${t.folder ? `/${t.folder}` : ""}`
    : "";
}

function pageUrl(t: Target, page: number): string {
  const q = new URLSearchParams({ agency: t.agency });
  if (t.folder) q.set("departmentFolder", t.folder);
  q.set("sort", "PostingDate");
  q.set("isDescendingSort", "true");
  q.set("page", String(page));
  return `${originOf(t.site)}/careers/home/index?${q}`;
}

const JOB_PATH_RE = /^\/careers\/[a-z0-9_-]+\/(?:[a-z0-9_-]+\/)?jobs\/(\d{1,12})(?:\/|$)/i;

/**
 * Parse one list page. `cards` is how many postings the page sent, before
 * unreadable ones are dropped, so one bad card can't make a full page look
 * like the last. Exported for tests.
 */
export function parseNeogovPage(
  html: string,
  site: Site,
): { roles: AtsRole[]; cards: number } {
  const origin = originOf(site);
  const items = html.split(/<li\s+class=["']list-item["']/i).slice(1);
  if (items.length === 0) {
    // An empty board, or a page past the last one.
    if (/jobs-not-found-container|search-results-listing-container/.test(html))
      return { roles: [], cards: 0 };
    throw new AtsFetchError(
      "neogov: answer is not a NEOGOV job list",
      VENDOR,
    );
  }
  const roles: AtsRole[] = [];
  for (const item of items) {
    const a = /<a\s[^>]*class=["'][^"']*\bitem-details-link\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      item,
    );
    if (!a) continue;
    const href = /\shref=["']([^"']+)["']/i.exec(a[0])?.[1];
    if (!href) continue;
    let url: URL;
    try {
      url = new URL(decodeEntities(href), origin);
    } catch {
      continue;
    }
    const id = url.origin === origin ? JOB_PATH_RE.exec(url.pathname)?.[1] : undefined;
    const title = inlineText(a[1]);
    if (!id || !title) continue;
    url.hash = "";
    url.search = "";
    const meta = /<ul\s+class=["']list-meta["'][^>]*>([\s\S]*?)<\/ul>/i.exec(item)?.[1] ?? "";
    const location = inlineText(/<li[^>]*>([\s\S]*?)<\/li>/i.exec(meta)?.[1] ?? "");
    roles.push({
      externalRoleId: id,
      title,
      location: location || null,
      departments: [],
      absoluteUrl: url.href,
      jdText: "",
      postedAt: null,
    });
  }
  if (roles.length === 0) {
    throw new AtsFetchError(
      "neogov: list page has postings but none could be read",
      VENDOR,
    );
  }
  return { roles, cards: items.length };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const t = neogovTarget(slug);
  if (!t) throw new AtsFetchError(`neogov slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(PAGE_DELAY_MS);
    const html = await vendorText(VENDOR, pageUrl(t, page), {
      label: `${slug} page ${page}`,
      headers: { accept: "text/html", "x-requested-with": "XMLHttpRequest" },
    });
    const { roles: found, cards } = parseNeogovPage(html, t.site);
    let fresh = 0;
    for (const r of found) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      fresh++;
    }
    // A short page is the last; a page with nothing new means the site is
    // repeating itself past the end.
    if (cards < PAGE_SIZE || fresh === 0) return roles;
  }
  return markTruncated(roles);
}

async function fetchRoleDetail(
  absoluteUrl: string,
): Promise<{ jdText: string } | null> {
  let url: URL;
  try {
    url = new URL(absoluteUrl);
  } catch {
    return null;
  }
  const site = siteOfHost(url.hostname);
  if (!site || url.protocol !== "https:" || !JOB_PATH_RE.test(url.pathname))
    return null;
  try {
    const res = await vendorFetch(VENDOR, `${originOf(site)}${url.pathname}`, {
      label: "posting",
      headers: { accept: "text/html" },
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const neogovAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["schooljobs/clarkcollege/facultypositions", "governmentjobs/sandiego"],
  vendor: VENDOR,
  displayName: "NEOGOV",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
