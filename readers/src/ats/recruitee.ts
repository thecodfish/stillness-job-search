// Recruitee (AZI-299). A board lives at https://<slug>.recruitee.com and its
// careers site reads every published offer from one public endpoint:
//
//   GET https://<slug>.recruitee.com/api/offers/
//   { offers: [{ id, title, careers_url, url, location, city, country,
//     remote, locations: [{ name, city, country }], published_at,
//     department, description, requirements }] }
//
// No paging: the list is the whole board, and it carries the JD. Offers whose
// title says "(sample)" are Recruitee's demo postings and are skipped.
// published_at is "YYYY-MM-DD HH:MM:SS UTC", read field by field.
//
// The offer link is careers_url (or url). Tenants often publish on their own
// domain, so the stored link is not host-locked, only required to be https;
// it is never fetched.
//
// Endpoint and payload learned from career-ops (providers/recruitee.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <slug>.recruitee.com is fetched, redirects refused.

import {
  htmlText,
  httpsUrl,
  idOf,
  inlineText,
  joinLocations,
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

const VENDOR = "recruitee";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "app",
  "api",
  "help",
  "support",
  "blog",
  "status",
  "careers",
  "static",
]);
const MAX_ROLES = 2000;
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) UTC$/;

const validSlug = (s: string) => SLUG_RE.test(s) && !RESERVED.has(s);

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.recruitee\.com$/);
  if (!m || !validSlug(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId =
    segs[0] === "o" && /^[A-Za-z0-9_-]{1,120}$/.test(segs[1] ?? "")
      ? segs[1]
      : null;
  return { slug: m[1], jobId };
}

function boardUrl(slug: string): string {
  return `https://${slug}.recruitee.com/`;
}

/** "YYYY-MM-DD HH:MM:SS UTC" as a Date, or null. Exported for tests. */
export function recruiteeDate(v: unknown): Date | null {
  const m = typeof v === "string" ? TIMESTAMP_RE.exec(v.trim()) : null;
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const ok =
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d &&
    dt.getUTCHours() === h &&
    dt.getUTCMinutes() === mi;
  return ok ? dt : null;
}

type Loc = { name?: unknown; city?: unknown; country?: unknown };
type Offer = {
  id?: unknown;
  slug?: unknown;
  title?: unknown;
  careers_url?: unknown;
  url?: unknown;
  location?: unknown;
  city?: unknown;
  country?: unknown;
  remote?: unknown;
  locations?: unknown;
  published_at?: unknown;
  department?: unknown;
  description?: unknown;
  requirements?: unknown;
};

function locationOf(o: Offer): string | null {
  const names = Array.isArray(o.locations)
    ? (o.locations as Loc[])
        .map((l) =>
          l && typeof l === "object" ? place(l.name, l.city, l.country) : "",
        )
        .filter(Boolean)
    : [];
  const remote = o.remote === true;
  if (names.length > 0) {
    const unique = [...new Set(names)];
    return joinLocations(
      remote && !unique.some((n) => /remote/i.test(n))
        ? [...unique, "Remote"]
        : unique,
    );
  }
  const single = place(o.location, o.city, o.country);
  const withRemote =
    remote && !/remote/i.test(single) ? place(single, "Remote") : single;
  return withRemote || null;
}

/** Map one offer to a role. Exported for tests. */
export function recruiteeRole(o: Offer): AtsRole | null {
  const id = idOf(o?.id);
  const title = inlineText(o?.title);
  if (
    !id ||
    !/^[A-Za-z0-9_-]{1,40}$/.test(id) ||
    !title ||
    /\(sample\)/i.test(title)
  )
    return null;
  const link = httpsUrl(o.careers_url) ?? httpsUrl(o.url);
  if (!link) return null;
  const jd = [htmlText(o.description), htmlText(o.requirements)]
    .filter(Boolean)
    .join("\n\n");
  const department = str(o.department);
  return {
    externalRoleId: id,
    title,
    location: locationOf(o),
    departments: department ? [department] : [],
    absoluteUrl: link,
    jdText: jd,
    postedAt: recruiteeDate(o.published_at),
  };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`recruitee slug malformed: ${slug}`, VENDOR);
  const json = await vendorJson<{ offers?: unknown }>(
    VENDOR,
    `https://${slug}.recruitee.com/api/offers/`,
    {
      label: `${slug} offers`,
    },
  );
  if (!json || typeof json !== "object" || !Array.isArray(json.offers)) {
    throw new AtsFetchError(
      `recruitee: ${slug} answer has no offers list`,
      VENDOR,
    );
  }
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const o of json.offers as Offer[]) {
    const role = o && typeof o === "object" ? recruiteeRole(o) : null;
    if (!role || seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    roles.push(role);
    if (roles.length >= MAX_ROLES) return markTruncated(roles);
  }
  return roles;
}

export const recruiteeAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["bunq", "channable"],
  vendor: VENDOR,
  displayName: "Recruitee",
  parseUrl,
  fetchJobs,
  boardUrl,
};
