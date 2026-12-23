// JazzHR (AZI-298). A board lives at https://<tenant>.applytojob.com/apply
// (postings at /apply/<id>/<title-slug>). The slug is the tenant.
//
// The board is one server-rendered page with every posting on it. Each card
// is an <li class="list-group-item"> with the posting link and a map-marker
// location; a plain pass over /apply/<id> links catches cards a redesign
// moved out of that wrapper. A page with posting links but no parsed cards
// is a markup change and throws, never reads as an empty board.
//
// The list has no JD. fetchRoleDetail reads the posting page's JobPosting
// JSON-LD.
//
// Page shape learned from career-ops (providers/jazzhr.mjs, MIT, (c) 2026
// Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md. This is a
// fresh implementation.
//
// SSRF: only <tenant>.applytojob.com is fetched (one DNS label), redirects
// refused.

import { decodeEntities, inlineText, jsonLdJobDescription, vendorFetch, vendorText } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "jazzhr";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ID_RE = /^[A-Za-z0-9]{4,40}$/;
const RESERVED = new Set(["www", "app", "api", "static", "help", "support"]);
const MAX_ROLES = 1000;

function validTenant(t: string): boolean {
  return TENANT_RE.test(t) && !RESERVED.has(t);
}

function origin(tenant: string): string {
  return `https://${tenant}.applytojob.com`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.applytojob\.com$/);
  if (!m || !validTenant(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "apply" && ID_RE.test(segs[1] ?? "") && segs[1] !== "jobs" ? segs[1] : null;
  return { slug: m[1], jobId };
}

function boardUrl(slug: string): string {
  return `${origin(slug)}/apply`;
}

/** The posting id and canonical link for an href on the board, or null. */
function postingOf(href: string, base: string): { id: string; url: string } | null {
  try {
    const u = new URL(decodeEntities(href), base);
    if (u.origin !== base) return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs[0] !== "apply" || !ID_RE.test(segs[1] ?? "") || segs[1] === "jobs") return null;
    u.search = "";
    u.hash = "";
    return { id: segs[1], url: u.href };
  } catch {
    return null;
  }
}

const CARD_RE = /<li\b[^>]*class=["'][^"']*\blist-group-item\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
const LINK_RE = /<a\b[^>]*href=["']([^"']*\/apply\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

/** Parse the board page. Exported for tests. */
export function parseJazzhrBoard(html: string, tenant: string): AtsRole[] {
  if (typeof html !== "string") throw new AtsFetchError("jazzhr: board page is not text", VENDOR);
  const base = origin(tenant);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  const add = (href: string, rawTitle: string, location: string | null) => {
    const p = postingOf(href, base);
    const title = inlineText(rawTitle);
    if (!p || !title || seen.has(p.id)) return;
    seen.add(p.id);
    roles.push({ externalRoleId: p.id, title, location, departments: [], absoluteUrl: p.url, jdText: "", postedAt: null });
  };
  for (const m of html.matchAll(CARD_RE)) {
    const card = m[1];
    const link = new RegExp(LINK_RE.source, "i").exec(card);
    if (!link) continue;
    const loc = card.match(/fa-map-marker[^>]*>\s*(?:<\/i>)?\s*([^<]+)/i);
    add(link[1], link[2], loc ? inlineText(loc[1]) || null : null);
  }
  for (const m of html.matchAll(LINK_RE)) add(m[1], m[2], null);
  if (roles.length === 0 && /href=["'][^"']*\/apply\/[A-Za-z0-9]{4,40}\//i.test(html)) {
    throw new AtsFetchError("jazzhr: board has posting links but no readable cards", VENDOR);
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validTenant(slug)) throw new AtsFetchError(`jazzhr slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(VENDOR, boardUrl(slug), { label: `${slug} board`, headers: { accept: "text/html" } });
  const roles = parseJazzhrBoard(html, slug);
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  try {
    // Keep the stored path (/apply/<id>/<title-slug>); the bare id path may
    // answer with a redirect, which is never followed.
    const path = new URL(absoluteUrl).pathname;
    const res = await vendorFetch(VENDOR, `${origin(parsed.slug)}${path}`, {
      label: `${parsed.slug} posting ${parsed.jobId}`,
      headers: { accept: "text/html" },
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const jazzhrAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["celanese", "nsiindustries"],
  vendor: VENDOR,
  displayName: "JazzHR",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
