// HireHive (AZI-299). A board lives at https://<slug>.hirehive.com and every
// tenant serves a public jobs API:
//
//   GET https://<slug>.hirehive.com/api/v2/jobs?page=N&page_size=100
//   { meta: { has_next_page }, items: [{ id, title, hosted_url, location,
//     country: { name }, published_date, description: { html, text } }] }
//
// A group tenant can list postings that live on a sister tenant, so a posting
// link may be on any <tenant>.hirehive.com host. A page that fails fails the
// whole fetch, so a partial board never reads as complete.
//
// Endpoint and payload learned from career-ops (providers/hirehive.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <slug>.hirehive.com is fetched, redirects refused.

import {
  dateOf,
  htmlText,
  idOf,
  inlineText,
  sleep,
  str,
  vendorJson,
} from "./http-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "hirehive";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "app",
  "accounts",
  "apply",
  "api",
  "help",
  "status",
  "blog",
]);
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

const validSlug = (s: string) => SLUG_RE.test(s) && !RESERVED.has(s);
const tenantHost = (host: string) => {
  const m = host.match(/^([a-z0-9-]+)\.hirehive\.com$/);
  return !!m && validSlug(m[1]);
};

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.hirehive\.com$/);
  if (!m || !validSlug(m[1])) return null;
  const job = url.pathname.match(/^\/job\/(\d{1,15})(?:\/|$)/);
  return { slug: m[1], jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  return `https://${slug}.hirehive.com/`;
}

type Item = {
  id?: unknown;
  title?: unknown;
  hosted_url?: unknown;
  location?: unknown;
  country?: { name?: unknown } | null;
  published_date?: unknown;
  description?: { html?: unknown; text?: unknown } | null;
};

/** Location text, with the country added when the text lacks it. Exported for tests. */
export function hirehiveLocation(item: Item): string | null {
  const text = str(item.location);
  const country = str(item.country?.name);
  if (!country) return text || null;
  if (!text) return country;
  const escaped = country.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}])${escaped}([^\\p{L}]|$)`, "iu").test(text)
    ? text
    : `${text}, ${country}`;
}

/** Map one item to a role. Exported for tests. */
export function hirehiveRole(item: Item): AtsRole | null {
  const title = inlineText(item?.title);
  let link: string | null = null;
  try {
    const u = new URL(str(item?.hosted_url));
    if (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.port &&
      tenantHost(u.hostname.toLowerCase())
    ) {
      link = u.href;
    }
  } catch {
    link = null;
  }
  if (!title || !link) return null;
  const rawId = idOf(item.id);
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(rawId) ? rawId : link;
  return {
    externalRoleId: id,
    title,
    location: hirehiveLocation(item),
    departments: [],
    absoluteUrl: link,
    jdText: htmlText(item.description?.html) || str(item.description?.text),
    postedAt: dateOf(item.published_date),
  };
}

type Page = { meta?: { has_next_page?: unknown }; items?: unknown };

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`hirehive slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(200);
    const json = await vendorJson<Page>(
      VENDOR,
      `https://${slug}.hirehive.com/api/v2/jobs?page=${page}&page_size=${PAGE_SIZE}`,
      { label: `${slug} page ${page}` },
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.items)) {
      throw new AtsFetchError(
        `hirehive: ${slug} page ${page} has no items list`,
        VENDOR,
      );
    }
    for (const item of json.items as Item[]) {
      const role = item && typeof item === "object" ? hirehiveRole(item) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
    if (json.meta?.has_next_page === false || json.items.length < PAGE_SIZE)
      return roles;
  }
  return markTruncated(roles);
}

export const hirehiveAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["amcsgroup", "mason-hayes-and-curran"],
  vendor: VENDOR,
  displayName: "HireHive",
  parseUrl,
  fetchJobs,
  boardUrl,
};
