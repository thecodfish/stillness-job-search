// Avature (AZI-298). A board lives on <tenant>.avature.net, usually at
//
//   https://<tenant>.avature.net[/<locale>]/<portal>/SearchJobs
//
// with postings at .../JobDetail/<title>/<id>. The slug is the host when the
// board sits at the default /careers/SearchJobs, otherwise host + path
// ("delta.avature.net/en_US/careers/SearchJobs"); a per-country
// .../JobOpenings<Name> list is kept the same way. Filter facets in a pasted
// URL are dropped, so the whole board is read.
//
// The list is server-rendered HTML, six postings per page (Avature ignores a
// larger page size). Pages are walked with jobOffset in steps of six; some
// tenants ignore jobOffset and page with a bare `offset`, so when page two
// brings nothing new it is retried once with `offset`. Each card is an
// <article class="article--result"> (or a <div class="article
// article--result">) with a JobDetail link, an optional location and a
// "Posted DD-Mon-YYYY" subtitle. A page with no cards must still carry
// Avature's list-controls toolbar, or it is a challenge, login or error page
// and throws rather than reading as an empty board.
//
// The list has no JD, and posting pages vary too much by tenant to read
// reliably, so Avature roles are not scored.
//
// Page shape and the offset self-heal learned from career-ops
// (providers/avature.mjs, MIT, (c) 2026 Santiago Fernández de Valderrama);
// see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <tenant>.avature.net is fetched (one DNS label), redirects
// refused.

import { decodeEntities, inlineText, sleep, vendorText } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "avature";
const HOST_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.avature\.net$/;
const RESERVED = new Set(["www", "api", "static", "eu", "us"]);
const DEFAULT_PATH = "/careers/SearchJobs";
const LIST_PATH_RE = /^(?:\/[A-Za-z]{2}_[A-Za-z]{2})?\/[A-Za-z0-9_-]{1,40}\/(?:SearchJobs|JobOpenings[A-Za-z0-9_-]{0,60})$/;
const PAGE_SIZE = 6;
const MAX_PAGES = 40;
const PAGE_DELAY_MS = 250;

function splitSlug(slug: string): { host: string; path: string } | null {
  const i = slug.indexOf("/");
  const host = (i === -1 ? slug : slug.slice(0, i)).toLowerCase();
  const path = i === -1 ? DEFAULT_PATH : slug.slice(i);
  const m = host.match(HOST_RE);
  if (!m || RESERVED.has(m[1])) return null;
  if (!LIST_PATH_RE.test(path)) return null;
  return { host, path };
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
  const m = host.match(HOST_RE);
  if (!m || RESERVED.has(m[1])) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const detail = path.match(/^((?:\/[A-Za-z]{2}_[A-Za-z]{2})?\/[A-Za-z0-9_-]{1,40})\/JobDetail(?:\/[^/]*)?\/(\d{1,12})$/);
  if (detail) {
    const listPath = `${detail[1]}/SearchJobs`;
    return { slug: listPath === DEFAULT_PATH ? host : `${host}${listPath}`, jobId: detail[2] };
  }
  if (LIST_PATH_RE.test(path) && path !== DEFAULT_PATH) return { slug: `${host}${path}`, jobId: null };
  return { slug: host, jobId: null };
}

function boardUrl(slug: string): string {
  const p = splitSlug(slug);
  return p ? `https://${p.host}${p.path}` : "";
}

const CARD_START = /<(article|div)\b[^>]*class=["'](?:article )?article--(?:result|jobs)\b[^"']*["']/gi;
const LISTING_PAGE = /class\s*=\s*["'][^"']*(?<![\w-])list-controls(?![\w-])/i;
const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function cards(html: string): string[] {
  const starts = [...html.matchAll(CARD_START)];
  return starts.map((m, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].index! : html.length;
    const block = html.slice(m.index!, end);
    if (m[1].toLowerCase() === "article") {
      const close = block.indexOf("</article>");
      return close === -1 ? block : block.slice(0, close);
    }
    return block;
  });
}

function postedOf(block: string): Date | null {
  const m = block.match(/Posted\s+(\d{1,2})-([A-Za-z]{3})-(\d{4})/);
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()];
  return mon === undefined ? null : new Date(Date.UTC(Number(m[3]), mon, Number(m[1])));
}

function locationOf(block: string): string | null {
  const m =
    block.match(/list-item-location[^>]*>([\s\S]*?)<\/span>/i) ||
    block.match(/subtitle--location[^>]*>([\s\S]*?)<\/span>/i) ||
    block.match(/class=["'][^"']*\blocation\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div|li)>/i);
  return m ? inlineText(m[1]) || null : null;
}

function idOfLink(u: URL): string | null {
  const m = u.pathname.match(/\/JobDetail(?:\/[^/]*)?\/(\d{1,12})\/?$/);
  if (m) return m[1];
  const q = u.searchParams.get("jobId");
  return /\/JobDetail\/?$/.test(u.pathname) && q && /^\d{1,12}$/.test(q) ? q : null;
}

/** Parse one list page. Exported for tests. */
export function parseAvaturePage(html: string, host: string): { roles: AtsRole[]; cards: number; listing: boolean } {
  if (typeof html !== "string") throw new AtsFetchError("avature: list page is not text", VENDOR);
  const roles: AtsRole[] = [];
  const blocks = cards(html);
  for (const block of blocks) {
    const link =
      block.match(/article__header__text__title[^>]*>\s*<a\b[^>]*href=["']([^"']*\/JobDetail[/?][^"']+)["'][^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<a\b[^>]*href=["']([^"']*\/JobDetail[/?][^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const title = inlineText(link[2]);
    if (!title) continue;
    let u: URL;
    try {
      u = new URL(decodeEntities(link[1]), `https://${host}/`);
    } catch {
      continue;
    }
    if (u.hostname.toLowerCase() !== host || (u.protocol !== "https:" && u.protocol !== "http:")) continue;
    u.protocol = "https:";
    const id = idOfLink(u);
    if (!id) continue;
    roles.push({
      externalRoleId: id,
      title,
      location: locationOf(block),
      departments: [],
      absoluteUrl: u.href,
      jdText: "",
      postedAt: postedOf(block),
    });
  }
  return { roles, cards: blocks.length, listing: LISTING_PAGE.test(html) };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const p = splitSlug(slug);
  if (!p) throw new AtsFetchError(`avature slug malformed: ${slug}`, VENDOR);
  const base = `https://${p.host}${p.path}`;
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let param = "jobOffset";
  let canSwitch = true;

  const getPage = async (key: string, page: number) => {
    const url = page === 0 ? base : `${base}?${key}=${page * PAGE_SIZE}`;
    const html = await vendorText(VENDOR, url, { label: `${slug} page ${page + 1}`, headers: { accept: "text/html" } });
    const parsed = parseAvaturePage(html, p.host);
    if (parsed.roles.length === 0 && !parsed.listing) {
      throw new AtsFetchError(`avature: ${slug} page ${page + 1} is not a job list (a challenge or error page?)`, VENDOR);
    }
    if (parsed.roles.length === 0 && parsed.cards > 0) {
      throw new AtsFetchError(`avature: ${slug} has job cards but none could be read`, VENDOR);
    }
    return parsed;
  };
  const absorb = (list: AtsRole[]) => {
    let fresh = 0;
    for (const r of list) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      fresh++;
    }
    return fresh;
  };

  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(PAGE_DELAY_MS);
    let res = await getPage(param, page);
    let fresh = absorb(res.roles);
    if (fresh === 0 && res.roles.length > 0 && canSwitch && page === 1) {
      canSwitch = false;
      await sleep(PAGE_DELAY_MS);
      const alt = await getPage("offset", page);
      const altFresh = absorb(alt.roles);
      if (altFresh > 0) {
        param = "offset";
        res = alt;
        fresh = altFresh;
      }
    }
    if (page === 1) canSwitch = false;
    if (fresh === 0 || res.roles.length < PAGE_SIZE) return roles;
  }
  return markTruncated(roles);
}

export const avatureAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["delta.avature.net/en_US/careers/SearchJobs", "synopsys.avature.net"],
  vendor: VENDOR,
  displayName: "Avature",
  parseUrl,
  fetchJobs,
  boardUrl,
};
