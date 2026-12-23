// Collage HR (AZI-298). A Collage job site lives at
//
//   https://secure.collage.co/jobs/<site>[/<posting-id>]
//
// and its page loads every open position from one public, no-auth call:
//
//   GET https://api.collage.co/v1/positions/<site>
//   -> [ { title, hostedUrl | url | applyUrl, location, department,
//          commitment, employmentType, descriptionPlain, createdDate, ... } ]
//
// (some tenants wrap the array as { positions: [...] }). The list carries the
// plain-text JD, so no detail fetch is needed. No pagination.
//
// Endpoint and payload shape learned from career-ops (providers/collage.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only api.collage.co is fetched. Posting links are stored, never
// fetched.

import { dateOf, httpsUrl, idOf, joinLocations, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "collage";
const SITE_HOST = "secure.collage.co";
const API = "https://api.collage.co/v1/positions/";
const SITE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
const MAX_ROLES = 300;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== SITE_HOST) return null;
  const m = url.pathname.match(/^\/jobs\/([^/]+)(?:\/([^/]+))?\/?$/);
  if (!m || !SITE_RE.test(m[1])) return null;
  return { slug: m[1], jobId: m[2] && /^[A-Za-z0-9_-]+$/.test(m[2]) ? m[2] : null };
}

function boardUrl(slug: string): string {
  return `https://${SITE_HOST}/jobs/${encodeURIComponent(slug)}`;
}

type CollageRow = Record<string, unknown>;

/** Parse the positions response. Exported for tests. */
export function parseCollagePositions(json: unknown): AtsRole[] {
  const rows: unknown = Array.isArray(json)
    ? json
    : json && typeof json === "object"
      ? (json as { positions?: unknown }).positions
      : null;
  if (!Array.isArray(rows)) {
    throw new AtsFetchError("collage: response has no positions array", VENDOR);
  }
  const roles: AtsRole[] = [];
  for (const r of rows as CollageRow[]) {
    if (!r || typeof r !== "object") continue;
    const title = str(r.title);
    const link = httpsUrl(r.hostedUrl) ?? httpsUrl(r.url) ?? httpsUrl(r.applyUrl);
    if (!title || !link) continue;
    const locs = Array.isArray(r.location) ? r.location.map(str) : [str(r.location)];
    const department = str(r.department);
    const extras = [
      str(r.commitment) && `Commitment: ${str(r.commitment)}`,
      str(r.employmentType) && `Employment type: ${str(r.employmentType)}`,
    ].filter(Boolean);
    const jd = typeof r.descriptionPlain === "string" ? r.descriptionPlain.trim() : "";
    roles.push({
      externalRoleId: idOf(r.id) || link,
      title,
      location: joinLocations(locs),
      departments: department ? [department] : [],
      absoluteUrl: link,
      jdText: [jd, extras.join("\n")].filter(Boolean).join("\n\n"),
      postedAt: dateOf(r.createdDate ?? r.createdAt ?? r.publishedAt),
    });
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!SITE_RE.test(slug)) throw new AtsFetchError(`collage site malformed: ${slug}`, VENDOR);
  const json = await vendorJson<unknown>(VENDOR, `${API}${encodeURIComponent(slug)}`, { label: slug });
  const roles = parseCollagePositions(json);
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

export const collageAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["collage", "toolbx"],
  vendor: VENDOR,
  displayName: "Collage",
  parseUrl,
  fetchJobs,
  boardUrl,
};
