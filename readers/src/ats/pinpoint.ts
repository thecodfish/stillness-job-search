// Pinpoint (AZI-299). A board lives at https://<slug>.pinpointhq.com and
// publishes every open posting in one public JSON call:
//
//   GET https://<slug>.pinpointhq.com/postings.json
//   { data: [{ id, title, url, location: { name, city, province },
//              job: { department }, description, ... }] }
//
// Some abandoned trial tenants answer with Pinpoint's canned demo postings
// instead of a 404. Those embed one exact, malformed YouTube link that no real
// posting would carry; such postings are skipped.
//
// Endpoint, payload and the demo marker learned from career-ops
// (providers/pinpoint.mjs, MIT, (c) 2026 Santiago Fernández de Valderrama);
// see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <slug>.pinpointhq.com is fetched, redirects refused. Posting
// links must be on the same tenant host.

import {
  htmlText,
  idOf,
  inlineText,
  place,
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

const VENDOR = "pinpoint";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "app",
  "api",
  "help",
  "support",
  "status",
  "blog",
  "developers",
  "static",
]);
const DEMO_MARKER =
  "youtube.com/embed/https://www.youtube.com/embed/pFxm6fszrpw";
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
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.pinpointhq\.com$/);
  if (!m || !validSlug(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const i = segs.indexOf("postings");
  const jobId =
    i >= 0 && /^[A-Za-z0-9-]{1,64}$/.test(segs[i + 1] ?? "")
      ? segs[i + 1]
      : null;
  return { slug: m[1], jobId };
}

function boardUrl(slug: string): string {
  return `https://${slug}.pinpointhq.com/`;
}

type Posting = {
  id?: unknown;
  title?: unknown;
  url?: unknown;
  location?: { name?: unknown; city?: unknown; province?: unknown } | null;
  job?: { department?: unknown } | null;
  description?: unknown;
};

/** Map one posting to a role. Exported for tests. */
export function pinpointRole(p: Posting, slug: string): AtsRole | null {
  const id = idOf(p?.id);
  const title = inlineText(p?.title);
  if (!/^[1-9]\d{0,14}$/.test(id) || !title) return null;
  if (typeof p.description === "string" && p.description.includes(DEMO_MARKER))
    return null;
  let link: string | null = null;
  try {
    const u = new URL(str(p.url));
    if (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      u.hostname.toLowerCase() === `${slug}.pinpointhq.com`
    ) {
      link = u.href;
    }
  } catch {
    link = null;
  }
  if (!link) return null;
  const loc = p.location && typeof p.location === "object" ? p.location : null;
  const location = str(loc?.name) || place(loc?.city, loc?.province);
  const dept = p.job?.department;
  const department =
    str(dept) || str((dept as { name?: unknown } | null)?.name);
  return {
    externalRoleId: id,
    title,
    location: location || null,
    departments: department ? [department] : [],
    absoluteUrl: link,
    jdText: htmlText(p.description),
    postedAt: null,
  };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`pinpoint slug malformed: ${slug}`, VENDOR);
  const json = await vendorJson<{ data?: unknown }>(
    VENDOR,
    `https://${slug}.pinpointhq.com/postings.json`,
    {
      label: `${slug} postings`,
    },
  );
  if (!json || typeof json !== "object" || !Array.isArray(json.data)) {
    throw new AtsFetchError(
      `pinpoint: ${slug} answer has no postings list`,
      VENDOR,
    );
  }
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const p of json.data as Posting[]) {
    const role = p && typeof p === "object" ? pinpointRole(p, slug) : null;
    if (!role || seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    roles.push(role);
    if (roles.length >= MAX_ROLES) return markTruncated(roles);
  }
  return roles;
}

export const pinpointAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["wisetechglobal", "singlestore"],
  vendor: VENDOR,
  displayName: "Pinpoint",
  parseUrl,
  fetchJobs,
  boardUrl,
};
