// Teamtailor (AZI-293). Every Teamtailor career site serves a public,
// no-auth RSS feed of its postings:
//
//   GET https://<slug>.teamtailor.com/jobs.rss[?offset=<n>]
//
// Regional tenants live one label deeper (crunchbase.na.teamtailor.com), so
// the slug is everything before ".teamtailor.com": "acme" or "acme.na".
// Each <item> carries the full JD in <description>, so no detail fetch is
// needed. The feed serves 100 items per request; we walk ?offset= in steps
// of 100 until a short page.
//
// Feed shape and pagination behaviour learned from career-ops
// (providers/teamtailor.mjs, MIT, (c) 2026 Santiago Fernández de
// Valderrama); see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <slug>.teamtailor.com is ever fetched, with redirects refused.
// Posting links may point at a branded domain; those are stored for display
// and never fetched.

import { stripJdHtml } from "./greenhouse";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  isDeadSlugStatus,
} from "./types";
import { isRedirect, redirectsTo } from "./http-helpers";

const HOST_SUFFIX = ".teamtailor.com";
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
// Teamtailor's own non-tenant hosts.
const RESERVED = new Set(["www", "app", "api", "support", "status", "docs", "blog", "help"]);
const PAGE_SIZE = 100;
// Where Teamtailor sends an unknown tenant.
const TEAMTAILOR_HOME: ReadonlySet<string> = new Set(["teamtailor.com", "www.teamtailor.com"]);
const MAX_PAGES = 5;
const MAX_ROLES = 300;
const FETCH_TIMEOUT_MS = 15000;

function hostFor(slug: string): string | null {
  const labels = slug.toLowerCase().split(".");
  if (labels.length < 1 || labels.length > 2) return null;
  if (!labels.every((l) => LABEL_RE.test(l))) return null;
  if (RESERVED.has(labels[0])) return null;
  return `${labels.join(".")}${HOST_SUFFIX}`;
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
  if (!host.endsWith(HOST_SUFFIX)) return null;
  const slug = host.slice(0, -HOST_SUFFIX.length);
  if (!hostFor(slug)) return null;
  // Posting paths look like /jobs/741211-vp-of-finance.
  const m = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/(\d+)/i);
  return { slug, jobId: m ? m[1] : null };
}

function boardUrl(slug: string): string {
  const host = hostFor(slug);
  return host ? `https://${host}/jobs` : `https://${slug}${HOST_SUFFIX}/jobs`;
}

function unwrap(inner: string): string {
  const cdata = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return (cdata ? cdata[1] : inner).trim();
}

function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? unwrap(m[1]) : "";
}

/** Plain text of a tag that holds no markup (titles, cities, dates). */
function textTag(block: string, name: string): string {
  return stripJdHtml(tag(block, name));
}

function httpsOrNull(value: string): string | null {
  try {
    const u = new URL(value);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Parse one page of a Teamtailor jobs.rss feed. Exported for tests. */
export function parseTeamtailorFeed(xml: string): AtsRole[] {
  const items = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) ?? [];
  const roles: AtsRole[] = [];
  for (const item of items) {
    const title = textTag(item, "title");
    const link = httpsOrNull(stripJdHtml(tag(item, "link")));
    if (!title || !link) continue;
    const idMatch = link.match(/\/jobs\/(\d+)/);
    const externalRoleId = idMatch?.[1] ?? (textTag(item, "guid") || link);

    const places: string[] = [];
    for (const [, loc] of item.matchAll(/<tt:location\b[^>]*>([\s\S]*?)<\/tt:location>/gi)) {
      const place = [textTag(loc, "tt:city"), textTag(loc, "tt:country")]
        .filter(Boolean)
        .join(", ");
      if (place && !places.includes(place)) places.push(place);
    }
    const remote = ["fully", "temporary"].includes(textTag(item, "remoteStatus").toLowerCase());
    if (remote && !places.some((p) => /\bremote\b/i.test(p))) places.push("Remote");

    const pub = Date.parse(textTag(item, "pubDate"));
    const department = textTag(item, "tt:department");
    roles.push({
      externalRoleId,
      title,
      location: places.length ? places.join(" · ") : null,
      departments: department ? [department] : [],
      absoluteUrl: link,
      jdText: stripJdHtml(tag(item, "description")),
      postedAt: Number.isNaN(pub) ? null : new Date(pub),
    });
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  const host = hostFor(slug);
  if (!host) throw new AtsFetchError(`teamtailor slug malformed: ${slug}`, "teamtailor");
  const feed = `https://${host}/jobs.rss`;
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = page === 0 ? feed : `${feed}?offset=${page * PAGE_SIZE}`;
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { accept: "application/rss+xml, application/xml, text/xml" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching teamtailor ${slug}: ${e instanceof Error ? e.message : String(e)}`,
        "teamtailor",
      );
    }
    // An unknown tenant redirects to Teamtailor's marketing site, which is a
    // dead board. Any other redirect (most often a board moved to the
    // company's own domain) keeps the saved link: the error carries no status
    // the refresh reads as dead. Only the first page can say "dead".
    if (
      page === 0 &&
      (res.status === 404 || (isRedirect(res) && redirectsTo(res, TEAMTAILOR_HOME)))
    ) {
      throw new AtsFetchError(`teamtailor board not found: ${slug}`, "teamtailor", 404);
    }
    if (isRedirect(res)) {
      throw new AtsFetchError(`teamtailor redirected ${slug} (${res.status})`, "teamtailor");
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `teamtailor responded ${res.status} for ${slug}`,
        "teamtailor",
        isDeadSlugStatus(res.status) ? undefined : res.status,
      );
    }
    const xml = await res.text();
    if (!/<channel\b/i.test(xml)) {
      throw new AtsFetchError(`teamtailor returned a non-RSS page for ${slug}`, "teamtailor", res.status);
    }
    const itemCount = (xml.match(/<item\b/gi) ?? []).length;
    let added = 0;
    for (const role of parseTeamtailorFeed(xml)) {
      if (seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (itemCount < PAGE_SIZE || added === 0 || roles.length >= MAX_ROLES) break;
  }
  return roles.slice(0, MAX_ROLES);
}

async function verifySlugExists(slug: string): Promise<boolean | null> {
  const host = hostFor(slug);
  if (!host) return false;
  try {
    const res = await fetch(`https://${host}/jobs.rss`, { method: "HEAD", redirect: "manual" });
    // Only a 404 counts as "no board": a false here makes the self-heal
    // pass clear the company's saved link, so a redirect stays "can't tell".
    if (res.status === 404) return false;
    if (res.ok) return true;
    return null;
  } catch {
    return null;
  }
}

export const teamtailorAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["templafy", "podimo"],
  vendor: "teamtailor",
  displayName: "Teamtailor",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
