// Polymer (AZI-298). A Polymer board lives at
//
//   https://jobs.polymer.co/<slug>[/<posting-id>]
//
// and reads a public, no-auth JSON list:
//
//   GET https://api.polymer.co/v1/hire/organizations/<slug>/jobs?page=N
//   -> { items: [ { id, title, job_post_url, display_location, city,
//                   state_region, country, remoteness_pretty, published_at,
//                   published_at_timestamp } ], meta: { count, is_last, ... } }
//
// The paging metadata is unreliable (career-ops measured `is_last: false` on
// an empty page 2), so the walk stops on an empty page, a page with nothing
// new, or `is_last` on a page that has rows. The list has no JD, so Polymer
// roles are listed but not scored. An unknown slug answers 422.
//
// Endpoint and paging behaviour learned from career-ops
// (providers/polymer.mjs, MIT, (c) 2026 Santiago Fernández de Valderrama);
// see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only api.polymer.co is fetched; posting links must be on
// jobs.polymer.co and are stored, never fetched.

import { dateOf, httpsUrl, idOf, place, sleep, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "polymer";
const BOARD_HOST = "jobs.polymer.co";
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_PAGES = 20;
const MAX_ROLES = 300;
const PAGE_DELAY_MS = 200;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== BOARD_HOST) return null;
  const [slug, jobId] = url.pathname.split("/").filter(Boolean);
  if (!slug || !SLUG_RE.test(slug.toLowerCase())) return null;
  return { slug: slug.toLowerCase(), jobId: jobId && /^\d+$/.test(jobId) ? jobId : null };
}

function boardUrl(slug: string): string {
  return `https://${BOARD_HOST}/${slug}`;
}

type PolymerPage = { items?: unknown; meta?: { is_last?: unknown } };

/** Parse one page of the Polymer jobs list. Exported for tests. */
export function parsePolymerPage(slug: string, json: unknown): { roles: AtsRole[]; rows: number; isLast: boolean } {
  const page = (json && typeof json === "object" ? json : {}) as PolymerPage;
  if (!Array.isArray(page.items)) throw new AtsFetchError("polymer: response has no items array", VENDOR);
  const roles: AtsRole[] = [];
  for (const r of page.items as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const id = idOf(r.id);
    const title = str(r.title);
    if (!id || !title) continue;
    const link =
      httpsUrl(r.job_post_url, (h) => h === BOARD_HOST) ?? `https://${BOARD_HOST}/${slug}/${encodeURIComponent(id)}`;
    const where = str(r.display_location) || place(r.city, r.state_region, r.country);
    const remote = str(r.remoteness_pretty);
    const location =
      [where, remote && !where.toLowerCase().includes(remote.toLowerCase()) ? remote : ""]
        .filter(Boolean)
        .join(" · ") || null;
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: link,
      jdText: "",
      postedAt: dateOf(r.published_at) ?? dateOf(r.published_at_timestamp),
    });
  }
  return { roles, rows: page.items.length, isLast: page.meta?.is_last === true };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!SLUG_RE.test(slug)) throw new AtsFetchError(`polymer slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(PAGE_DELAY_MS);
    const json = await vendorJson<unknown>(
      VENDOR,
      `https://api.polymer.co/v1/hire/organizations/${slug}/jobs?page=${page}`,
      { label: `${slug} page ${page}` },
    );
    const { roles: batch, rows, isLast } = parsePolymerPage(slug, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    if (rows === 0 || added === 0 || isLast) return roles.slice(0, MAX_ROLES);
    if (roles.length >= MAX_ROLES) return markTruncated(roles.slice(0, MAX_ROLES));
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

export const polymerAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["rune", "practice"],
  vendor: VENDOR,
  displayName: "Polymer",
  parseUrl,
  fetchJobs,
  boardUrl,
};
