// Homerun (AZI-299). A board lives at https://<slug>.homerun.co and every
// account publishes its open jobs as a public Atom feed:
//
//   GET https://feed.homerun.co/<slug>
//   <feed><entry>
//     <title>, <link rel="alternate" href="https://…">, <id>job_…</id>,
//     <description type="html">CDATA</description>,
//     <location><name>…</name></location>, <updated>YYYY-MM-DD HH:MM:SS</updated>
//   </entry>…</feed>
//
// One request is the whole board, JD included. <updated> is the posting's
// last change, not its first publish, so postedAt is marked approximate. An
// unknown slug answers a redirect to Homerun's 404 page; a redirect is never
// read as a dead board (AZI-293), it is an error and the saved link stays.
// Entry links may sit on a tenant's own domain; they are stored, never
// fetched.
//
// Feed shape learned from career-ops (providers/homerun.mjs, MIT, (c) 2026
// Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md. This is a
// fresh implementation.
//
// SSRF: only feed.homerun.co is fetched, redirects refused.

import { htmlText, httpsUrl, inlineText, vendorText } from "./http-helpers";
import { blocks, maskCdata, openCount, tagText } from "./xml-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "homerun";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "feed",
  "app",
  "api",
  "help",
  "support",
  "status",
  "blog",
  "404",
  "static",
  "cdn",
]);
const MAX_ROLES = 1000;

const validSlug = (s: string) => SLUG_RE.test(s) && !RESERVED.has(s);

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host === "feed.homerun.co") {
    const seg = url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
    return validSlug(seg) ? { slug: seg, jobId: null } : null;
  }
  const m = host.match(/^([a-z0-9-]+)\.homerun\.co$/);
  if (!m || !validSlug(m[1])) return null;
  return { slug: m[1], jobId: null };
}

function boardUrl(slug: string): string {
  return `https://${slug}.homerun.co/`;
}

/** "YYYY-MM-DD HH:MM:SS" (UTC) or an ISO date with a zone; else null. */
function feedDate(v: string): Date | null {
  const naive = v.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/);
  if (
    !naive &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(
      v,
    )
  )
    return null;
  const ms = Date.parse(naive ? `${naive[1]}T${naive[2]}Z` : v);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/** Parse the Atom feed. Exported for tests. */
export function parseHomerunFeed(xml: string, slug: string): AtsRole[] {
  if (typeof xml !== "string" || !/<feed\b/i.test(xml)) {
    throw new AtsFetchError(
      `homerun: ${slug} feed is not an Atom feed`,
      VENDOR,
    );
  }
  const { masked, parts } = maskCdata(xml);
  if (!/<\/feed\s*>/i.test(masked))
    throw new AtsFetchError(`homerun: ${slug} feed was cut short`, VENDOR);
  const entries = blocks(masked, "entry");
  if (entries.length !== openCount(masked, "entry")) {
    throw new AtsFetchError(
      `homerun: ${slug} feed has an unclosed entry`,
      VENDOR,
    );
  }
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const title = inlineText(tagText(e, parts, "title"));
    const href =
      /<link\b(?=[^>]*\brel=["']alternate["'])[^>]*\bhref=["']([^"']+)["']/i.exec(
        e,
      )?.[1] ?? /<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(e)?.[1];
    const link = httpsUrl(href ? tagText(`<x>${href}</x>`, parts, "x") : "");
    const rawId = tagText(e, parts, "id");
    const id = /^[A-Za-z0-9_-]{1,80}$/.test(rawId) ? rawId : (link ?? "");
    if (!title || !link || !id || seen.has(id)) continue;
    seen.add(id);
    const loc = /<location\b[^>]*>([\s\S]*?)<\/location\s*>/i.exec(e)?.[1];
    const posted = feedDate(tagText(e, parts, "updated"));
    roles.push({
      externalRoleId: id,
      title,
      location: loc ? inlineText(tagText(loc, parts, "name")) || null : null,
      departments: [],
      absoluteUrl: link,
      jdText: htmlText(tagText(e, parts, "description")),
      postedAt: posted,
      ...(posted ? { postedAtApproximate: true } : {}),
    });
  }
  if (entries.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `homerun: ${slug} feed has entries but none could be read`,
      VENDOR,
    );
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`homerun slug malformed: ${slug}`, VENDOR);
  const xml = await vendorText(VENDOR, `https://feed.homerun.co/${slug}`, {
    label: `${slug} feed`,
    headers: { accept: "application/atom+xml, application/xml" },
  });
  const roles = parseHomerunFeed(xml, slug);
  return roles.length > MAX_ROLES
    ? markTruncated(roles.slice(0, MAX_ROLES))
    : roles;
}

export const homerunAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["2manydots", "51north"],
  vendor: VENDOR,
  displayName: "Homerun",
  parseUrl,
  fetchJobs,
  boardUrl,
};
