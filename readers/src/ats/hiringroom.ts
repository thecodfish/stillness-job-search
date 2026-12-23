// HiringRoom (AZI-301). A Latin American ATS (Argentina, Chile, Mexico,
// Colombia). Each customer gets a subdomain:
//
//   https://<company>.hiringroom.com/portal/jobs      (newer portal layout)
//   https://<company>.hiringroom.com/jobs             (legacy layout)
//
// The portal page carries the open roles as a schema.org ItemList of
// JobPosting in its JSON-LD, with the description inline. When that block
// is there it is the whole board, even when it is empty. Tenants still on
// the legacy layout answer the portal with an error or a page without the
// block, and their /jobs page lists cards instead:
//
//   <a href="/jobs/get_vacancy/<hex id>"> ... <h4 class="name__vacancy">
//   Title</h4> ... <i class="hr-Location-pin"></i><span>City</span> ...
//
// Portal tenants answer /jobs with a redirect, which is refused like any
// other, so no board check clears a saved link because of it.
//
// The slug is the subdomain. fetchRoleDetail reads the posting page's
// JobPosting JSON-LD for roles whose list row had no description.
//
// Pages and markup learned from career-ops (providers/hiringroom.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <company>.hiringroom.com is fetched, redirects refused.
// Posting links must be on the same subdomain and are rebuilt from the id.

import {
  dateOf,
  decodeEntities,
  htmlText,
  inlineText,
  jsonLdJobDescription,
  place,
  vendorFetch,
  vendorText,
} from "./http-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
} from "./types";

const VENDOR = "hiringroom";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www", "api", "app", "apps", "help", "blog", "status", "static", "cdn",
  "mail", "support", "docs", "login", "admin",
]);
const ID_RE = /^[a-f0-9]{6,64}$/i;
const VACANCY_PATH_RE = /^\/jobs\/get_vacancy\/([a-f0-9]{6,64})\/?$/i;

function slugOk(slug: string): boolean {
  return SLUG_RE.test(slug) && !RESERVED.has(slug);
}

const origin = (slug: string) => `https://${slug}.hiringroom.com`;
const postingUrl = (slug: string, id: string) =>
  `${origin(slug)}/jobs/get_vacancy/${id.toLowerCase()}`;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.hiringroom\.com$/);
  if (!m || !slugOk(m[1])) return null;
  const path = url.pathname;
  if (!(path === "/" || /^\/(?:portal\/)?jobs(?:\/|$)/i.test(path))) return null;
  const job = path.match(VACANCY_PATH_RE);
  return { slug: m[1], jobId: job ? job[1].toLowerCase() : null };
}

function boardUrl(slug: string): string {
  return slugOk(slug) ? `${origin(slug)}/portal/jobs` : "";
}

/** The vacancy id of a posting link on this subdomain, or null. */
function vacancyId(href: unknown, slug: string): string | null {
  if (typeof href !== "string" || !href.trim()) return null;
  let u: URL;
  try {
    u = new URL(decodeEntities(href.trim()), `${origin(slug)}/`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname.toLowerCase() !== `${slug}.hiringroom.com`) {
    return null;
  }
  const m = u.pathname.match(VACANCY_PATH_RE);
  return m ? m[1].toLowerCase() : null;
}

function ldBlocks(html: string): unknown[] {
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi;
  const out: unknown[] = [];
  for (const m of html.matchAll(re)) {
    try {
      out.push(JSON.parse(m[1]));
    } catch {
      // a broken block is skipped
    }
  }
  return out;
}

function typeIs(o: Record<string, unknown>, t: string): boolean {
  const type = o["@type"];
  return type === t || (Array.isArray(type) && type.includes(t));
}

function findItemList(node: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 5 || !node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findItemList(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const o = node as Record<string, unknown>;
  if (typeIs(o, "ItemList")) return o;
  return o["@graph"] ? findItemList(o["@graph"], depth + 1) : null;
}

function addressOf(loc: unknown): string {
  const first = Array.isArray(loc) ? loc[0] : loc;
  if (!first || typeof first !== "object") return "";
  const addr = (first as Record<string, unknown>).address;
  if (typeof addr === "string") return inlineText(addr);
  if (!addr || typeof addr !== "object") return "";
  const a = addr as Record<string, unknown>;
  const country =
    a.addressCountry && typeof a.addressCountry === "object"
      ? (a.addressCountry as Record<string, unknown>).name
      : a.addressCountry;
  return place(a.addressLocality, a.addressRegion, country);
}

/**
 * The roles in the portal page's JSON-LD ItemList, or null when the page
 * has no ItemList. Exported for tests.
 */
export function parseHiringroomPortal(html: string, slug: string): AtsRole[] | null {
  let list: Record<string, unknown> | null = null;
  for (const block of ldBlocks(html)) {
    list = findItemList(block);
    if (list) break;
  }
  if (!list) return null;
  const items = Array.isArray(list.itemListElement) ? list.itemListElement : [];
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const el of items) {
    if (!el || typeof el !== "object") continue;
    const e = el as Record<string, unknown>;
    const posting = (
      e.item && typeof e.item === "object" ? e.item : e
    ) as Record<string, unknown>;
    if (!typeIs(posting, "JobPosting")) continue;
    const id = vacancyId(posting.url ?? e.url, slug);
    const title = inlineText(posting.title ?? posting.name);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const date = dateOf(posting.datePosted);
    roles.push({
      externalRoleId: id,
      title,
      location: addressOf(posting.jobLocation) || null,
      departments: [],
      absoluteUrl: postingUrl(slug, id),
      jdText: htmlText(posting.description),
      postedAt: date && !Number.isNaN(date.getTime()) ? date : null,
    });
  }
  return roles;
}

/** The roles on a legacy /jobs page. Throws when it shows none. Exported for tests. */
export function parseHiringroomLegacy(html: string, slug: string): AtsRole[] {
  const anchor = /<a\b[^>]*\bhref\s*=\s*["']([^"']*\/jobs\/get_vacancy\/[^"']*)["'][^>]*>/gi;
  const hits = [...html.matchAll(anchor)];
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  hits.forEach((m, i) => {
    const id = vacancyId(m[1], slug);
    if (!id || seen.has(id)) return;
    const end = i + 1 < hits.length ? hits[i + 1].index : m.index + 4000;
    const card = html.slice(m.index, end);
    const title = inlineText(
      card.match(/<h4\b[^>]*class\s*=\s*["'][^"']*name__vacancy[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i)?.[1],
    );
    if (!title) return;
    seen.add(id);
    const loc = inlineText(
      card.match(/hr-Location-pin[^>]*>(?:\s*<\/i>)?([\s\S]*?)<\/(?:span|p|div|li|small)>/i)?.[1],
    );
    roles.push({
      externalRoleId: id,
      title,
      location: loc || null,
      departments: [],
      absoluteUrl: postingUrl(slug, id),
      jdText: "",
      postedAt: null,
    });
  });
  if (!roles.length) {
    throw new AtsFetchError(`hiringroom: ${slug} /jobs shows no vacancy cards`, VENDOR);
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!slugOk(slug)) throw new AtsFetchError(`hiringroom slug malformed: ${slug}`, VENDOR);
  let portal: AtsRole[] | null = null;
  try {
    const html = await vendorText(VENDOR, `${origin(slug)}/portal/jobs`, {
      label: `${slug} portal`,
      headers: { accept: "text/html" },
    });
    portal = parseHiringroomPortal(html, slug);
  } catch {
    // Legacy tenants have no portal page; their /jobs page is read below.
  }
  if (portal) return portal;
  const legacy = await vendorText(VENDOR, `${origin(slug)}/jobs`, {
    label: `${slug} jobs`,
    headers: { accept: "text/html" },
  });
  return parseHiringroomLegacy(legacy, slug);
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parts = parseUrl(absoluteUrl);
  if (!parts?.jobId || !ID_RE.test(parts.jobId)) return null;
  try {
    const res = await vendorFetch(VENDOR, postingUrl(parts.slug, parts.jobId), {
      label: "posting",
      headers: { accept: "text/html" },
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const hiringroomAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["vangwe", "pampatalents"],
  vendor: VENDOR,
  displayName: "HiringRoom",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
