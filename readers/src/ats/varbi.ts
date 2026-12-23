// Varbi (AZI-299). A Nordic ATS used widely by universities, regions and
// municipalities. Each tenant publishes an RSS feed of its open postings:
//
//   GET https://<tenant>.varbi.com/what:rssfeed/
//   <rss><channel><title>New jobs at …</title>
//     <item><title>…</title><link>https://<tenant>.varbi.com/en/what:job/jobID:123/</link>
//       <pubDate>RFC 822</pubDate></item>
//
// The feed carries no description or place, so Varbi roles are not scored.
//
// Feed URL and item shape learned from career-ops (providers/varbi.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <tenant>.varbi.com is fetched, redirects refused. Posting links
// must be on the same tenant host.

import { dateOf, inlineText, vendorText } from "./http-helpers";
import { blocks, maskCdata, openCount, tagText } from "./xml-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "varbi";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "app",
  "api",
  "help",
  "status",
  "blog",
  "static",
  "cdn",
]);
const MAX_ROLES = 2000;

const validSlug = (s: string) => SLUG_RE.test(s) && !RESERVED.has(s);

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.varbi\.com$/);
  if (!m || !validSlug(m[1])) return null;
  const job = /\/what:job\/jobID:(\d{1,15})\/?$/.exec(url.pathname);
  return { slug: m[1], jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  return `https://${slug}.varbi.com/`;
}

/** Parse the RSS feed. Exported for tests. */
export function parseVarbiFeed(xml: string, slug: string): AtsRole[] {
  const body = typeof xml === "string" ? xml.replace(/^﻿/, "") : "";
  const { masked, parts } = maskCdata(body);
  if (!/<rss\b/i.test(masked) || !/<channel\b/i.test(masked)) {
    throw new AtsFetchError(`varbi: ${slug} feed is not an RSS feed`, VENDOR);
  }
  if (!/<\/rss\s*>/i.test(masked))
    throw new AtsFetchError(`varbi: ${slug} feed was cut short`, VENDOR);
  const items = blocks(masked, "item");
  if (items.length !== openCount(masked, "item")) {
    throw new AtsFetchError(`varbi: ${slug} feed has an unclosed item`, VENDOR);
  }
  const linkRe = new RegExp(
    `^https://${slug}\\.varbi\\.com/(?:en|se|sv|no|fi|da|nl)/what:job/jobID:(\\d{1,15})/?$`,
  );
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const link = tagText(item, parts, "link");
    const id = linkRe.exec(link)?.[1];
    const title = inlineText(tagText(item, parts, "title"));
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    roles.push({
      externalRoleId: id,
      title,
      location: null,
      departments: [],
      absoluteUrl: link,
      jdText: "",
      postedAt: dateOf(tagText(item, parts, "pubDate")),
    });
  }
  if (items.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `varbi: ${slug} feed has items but none could be read`,
      VENDOR,
    );
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`varbi slug malformed: ${slug}`, VENDOR);
  const xml = await vendorText(
    VENDOR,
    `https://${slug}.varbi.com/what:rssfeed/`,
    {
      label: `${slug} feed`,
      headers: { accept: "application/rss+xml, application/xml" },
    },
  );
  const roles = parseVarbiFeed(xml, slug);
  return roles.length > MAX_ROLES
    ? markTruncated(roles.slice(0, MAX_ROLES))
    : roles;
}

export const varbiAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["ki", "lu"],
  vendor: VENDOR,
  displayName: "Varbi",
  parseUrl,
  fetchJobs,
  boardUrl,
};
