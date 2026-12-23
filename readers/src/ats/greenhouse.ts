// Greenhouse Job Board API client. Public per-company endpoint, no auth:
//   GET https://boards-api.greenhouse.io/v1/boards/<slug>/jobs?content=true
//
// Returns every open role at <slug> with full JD content. Harvest is the
// other Greenhouse API but requires per-customer auth and is not usable
// here — we'd need each target company to issue us a key.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  readVendorJson,
} from "./types";

const GREENHOUSE_JOB_BOARD_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
]);

export type GreenhouseUrlParts = AtsUrlParts;

/**
 * Parse a Greenhouse URL into its slug and (optional) job id.
 *
 * Accepts:
 *   https://boards.greenhouse.io/<slug>
 *   https://boards.greenhouse.io/<slug>/jobs/<id>
 *   https://job-boards.greenhouse.io/<slug>
 *   https://job-boards.greenhouse.io/<slug>/jobs/<id>
 *
 * Returns null for anything else (other hosts, missing slug, non-URL input).
 */
export function parseGreenhouseUrl(raw: string): GreenhouseUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!GREENHOUSE_JOB_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  // /<slug>/jobs/<id>
  const jobId =
    segments.length >= 3 && segments[1].toLowerCase() === "jobs"
      ? segments[2]
      : null;
  return { slug, jobId };
}

export type GreenhouseRole = AtsRole;

type RawGreenhouseJob = {
  id: number | string;
  title?: string;
  absolute_url?: string;
  location?: { name?: string } | null;
  departments?: Array<{ name?: string }> | null;
  content?: string;
  first_published?: string;
  updated_at?: string;
};

type RawGreenhouseResponse = {
  jobs?: RawGreenhouseJob[];
};

/**
 * @deprecated Kept for any direct callers; new code should rely on
 * `AtsFetchError` from `./types`. Adapter throws `AtsFetchError` now.
 */
export class GreenhouseFetchError extends AtsFetchError {
  constructor(message: string, status?: number) {
    super(message, "greenhouse", status);
    this.name = "GreenhouseFetchError";
  }
}

/**
 * Fetch every open role for a Greenhouse slug. Returns an empty array if
 * the board exists but has no jobs. Throws `AtsFetchError` with
 * status=404 for an unknown slug, status=other for transport / 5xx errors.
 *
 * Caller is responsible for caching — this function always hits the wire.
 */
export async function fetchGreenhouseJobs(slug: string): Promise<GreenhouseRole[]> {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching greenhouse slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "greenhouse",
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`greenhouse slug not found: ${slug}`, "greenhouse", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `greenhouse responded ${res.status} for slug ${slug}`,
      "greenhouse",
      res.status,
    );
  }
  const data = await readVendorJson<RawGreenhouseResponse>(res, "greenhouse");
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  return jobs.map(normalizeJob).filter((j): j is GreenhouseRole => j !== null);
}

function normalizeJob(raw: RawGreenhouseJob): GreenhouseRole | null {
  if (raw.id == null || !raw.title || !raw.absolute_url) return null;
  const departments = Array.isArray(raw.departments)
    ? raw.departments
        .map((d) => (typeof d?.name === "string" ? d.name : null))
        .filter((n): n is string => !!n)
    : [];
  // AZI-283: `updated_at` resets on every edit, so a date that came from it
  // is flagged approximate and kept out of first_posted_at.
  const firstPublished = parseDate(raw.first_published);
  const posted = firstPublished ?? parseDate(raw.updated_at) ?? null;
  return {
    externalRoleId: String(raw.id),
    title: raw.title.trim(),
    location: typeof raw.location?.name === "string" ? raw.location.name : null,
    departments,
    absoluteUrl: raw.absolute_url,
    jdText: stripJdHtml(raw.content ?? ""),
    postedAt: posted,
    ...(posted && !firstPublished ? { postedAtApproximate: true } : {}),
  };
}

function parseDate(s: string | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Greenhouse returns HTML-encoded job descriptions in `content` (entities
 * are double-encoded — `&lt;p&gt;` instead of `<p>`). Decode entities,
 * convert block tags to newlines, drop remaining tags. Good enough for
 * downstream readers (UI, fit grouping); not a full HTML→Markdown pass.
 */
export function stripJdHtml(content: string): string {
  if (!content) return "";
  const decoded = decodeHtmlEntities(content);
  // Block-level tags → newlines so paragraphs survive the strip.
  const withBreaks = decoded
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ");
  const noTags = withBreaks.replace(/<[^>]+>/g, "");
  // Re-decode in case stripped tags exposed nested entities.
  const decodedAgain = decodeHtmlEntities(noTags);
  return decodedAgain
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/**
 * Build the canonical board URL for a slug. Used when add-by-URL creates
 * a new company so the `ats_url` field has a stable shape.
 */
export function greenhouseBoardUrl(slug: string): string {
  return `https://boards.greenhouse.io/${slug}`;
}

// Greenhouse's JSON API does 404 properly for unknown slugs (unlike
// Lever), so this verifier is mostly defensive — kept so every adapter
// answers the same shape. HEAD the public board page.
async function verifyGreenhouseSlug(slug: string): Promise<boolean | null> {
  try {
    const res = await fetch(greenhouseBoardUrl(slug), {
      method: "HEAD",
      redirect: "manual",
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}

export const greenhouseAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["waymo", "toast"],
  vendor: "greenhouse",
  displayName: "Greenhouse",
  parseUrl: parseGreenhouseUrl,
  fetchJobs: fetchGreenhouseJobs,
  boardUrl: greenhouseBoardUrl,
  verifySlugExists: verifyGreenhouseSlug,
};
