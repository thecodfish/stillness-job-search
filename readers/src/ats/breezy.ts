// Breezy HR (AZI-293). Every Breezy board serves its published positions as
// a public JSON array, with the full JD when asked for the verbose form:
//
//   GET https://<tenant>.breezy.hr/json?verbose=true
//   [{ id, friendly_id, name, url, published_date, location: { name, city,
//      state, country: { name }, is_remote }, department, salary,
//      description (HTML) }]
//
// Board:   https://<tenant>.breezy.hr
// Posting: https://<tenant>.breezy.hr/p/<id>-<slug>
//
// Endpoint and payload shape learned from career-ops (providers/breezy.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama; see
// THIRD_PARTY_NOTICES.md); `verbose=true` checked against a live board on
// Dec 6, 2026. This is a fresh implementation.
//
// SSRF: only <tenant>.breezy.hr is ever fetched, with redirects refused.
// Breezy's authenticated API (api.breezy.hr) is never used.

import { stripJdHtml } from "./greenhouse";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  isDeadSlugStatus,
  readVendorJson,
} from "./types";
import { isRedirect, redirectsTo } from "./http-helpers";

const HOST_SUFFIX = ".breezy.hr";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const RESERVED = new Set(["www", "app", "api", "help", "developer", "marketplace", "support"]);
const MAX_ROLES = 300;
// Where Breezy sends an unknown tenant.
const BREEZY_HOME: ReadonlySet<string> = new Set(["breezy.hr", "www.breezy.hr"]);
const FETCH_TIMEOUT_MS = 15000;

function validTenant(slug: string): boolean {
  return TENANT_RE.test(slug) && !RESERVED.has(slug);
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
  if (!validTenant(slug)) return null;
  const m = url.pathname.match(/^\/p\/([a-z0-9]+)(?:-|$)/i);
  return { slug, jobId: m ? m[1] : null };
}

function boardUrl(slug: string): string {
  return `https://${slug}${HOST_SUFFIX}`;
}

type RawBreezyPosition = {
  id?: string;
  name?: string;
  url?: string;
  published_date?: string;
  department?: string | { name?: string } | null;
  salary?: string | null;
  description?: string;
  location?: {
    name?: string;
    city?: string;
    state?: string | { name?: string };
    country?: { name?: string } | string;
    is_remote?: boolean;
  } | null;
};

function nameOf(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string") {
    return ((v as { name: string }).name).trim();
  }
  return "";
}

function locationOf(loc: RawBreezyPosition["location"]): string | null {
  if (!loc) return null;
  const country = nameOf(loc.country);
  let place = nameOf(loc.name);
  if (!place) {
    place = [nameOf(loc.city), nameOf(loc.state), country].filter(Boolean).join(", ");
  } else if (country && !place.toLowerCase().includes(country.toLowerCase())) {
    place = `${place}, ${country}`;
  }
  if (loc.is_remote && !/\bremote\b/i.test(place)) place = place ? `${place} · Remote` : "Remote";
  return place || null;
}

/** Normalize a Breezy /json payload. Exported for tests. */
export function parseBreezyPositions(data: unknown, slug: string): AtsRole[] {
  if (!Array.isArray(data)) {
    // [] is an empty board; anything else is a changed or failing API.
    throw new AtsFetchError(`breezy returned a non-array body for ${slug}`, "breezy");
  }
  const roles: AtsRole[] = [];
  for (const raw of data as RawBreezyPosition[]) {
    if (!raw?.name) continue;
    let absoluteUrl: string | null = null;
    try {
      const u = new URL(raw.url ?? "");
      if (u.protocol === "https:") absoluteUrl = u.href;
    } catch {
      /* dropped below */
    }
    if (!absoluteUrl) continue;
    const externalRoleId = raw.id?.trim() || parseUrl(absoluteUrl)?.jobId || absoluteUrl;
    const posted = raw.published_date ? Date.parse(raw.published_date) : NaN;
    const department = nameOf(raw.department);
    const salary = typeof raw.salary === "string" ? raw.salary.trim() : "";
    roles.push({
      externalRoleId,
      title: raw.name.trim(),
      location: locationOf(raw.location),
      departments: department ? [department] : [],
      absoluteUrl,
      jdText: stripJdHtml(raw.description ?? ""),
      postedAt: Number.isNaN(posted) ? null : new Date(posted),
      compensation: salary || null,
    });
    if (roles.length >= MAX_ROLES) break;
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  if (!validTenant(slug)) throw new AtsFetchError(`breezy slug malformed: ${slug}`, "breezy");
  let res: Response;
  try {
    res = await fetch(`${boardUrl(slug)}/json?verbose=true`, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching breezy ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "breezy",
    );
  }
  // An unknown tenant redirects to Breezy's marketing site, which is a dead
  // board. Any other redirect (a moved or custom-domain board) keeps the
  // saved link: the error carries no status the refresh reads as dead.
  if (res.status === 404 || (isRedirect(res) && redirectsTo(res, BREEZY_HOME))) {
    throw new AtsFetchError(`breezy board not found: ${slug}`, "breezy", 404);
  }
  if (isRedirect(res)) {
    throw new AtsFetchError(`breezy redirected ${slug} (${res.status})`, "breezy");
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `breezy responded ${res.status} for ${slug}`,
      "breezy",
      isDeadSlugStatus(res.status) ? undefined : res.status,
    );
  }
  return parseBreezyPositions(await readVendorJson<unknown>(res, "breezy"), slug);
}

async function verifySlugExists(slug: string): Promise<boolean | null> {
  if (!validTenant(slug)) return false;
  try {
    const res = await fetch(`${boardUrl(slug)}/json`, { method: "HEAD", redirect: "manual" });
    // Only a 404 counts as "no board": a false here makes the self-heal
    // pass clear the company's saved link, so a redirect stays "can't tell".
    if (res.status === 404) return false;
    if (res.ok) return true;
    return null;
  } catch {
    return null;
  }
}

export const breezyAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["new-incentives", "amazingtalker"],
  vendor: "breezy",
  displayName: "Breezy HR",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
