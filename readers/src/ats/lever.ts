// Lever Postings API. Public per-company endpoint, no auth:
//   GET https://api.lever.co/v0/postings/<slug>?mode=json
//
// Public board URLs live at https://jobs.lever.co/<slug>/<posting-id>.
// Unlike Greenhouse, the response is a bare JSON array (no `jobs:` wrapper)
// and descriptions are already plain text in `descriptionPlain` — no HTML
// strip pass needed.

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  readVendorJson,
} from "./types";

const LEVER_JOB_BOARD_HOSTS = new Set(["jobs.lever.co"]);

function parseUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!LEVER_JOB_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  // Lever URL shape: /<slug> (board) or /<slug>/<posting-id> (posting).
  // Posting ids are UUIDs in practice but we don't validate — anything
  // in the second segment is taken as the job id.
  const jobId = segments.length >= 2 ? segments[1] : null;
  return { slug, jobId };
}

type RawLeverPosting = {
  id?: string;
  text?: string;
  hostedUrl?: string;
  applyUrl?: string;
  descriptionPlain?: string;
  description?: string;
  createdAt?: number;
  // Present when the posting shows comp. `salaryDescriptionPlain` is the
  // human-readable string; `salaryRange` is the structured fallback.
  salaryDescriptionPlain?: string;
  salaryRange?: {
    min?: number;
    max?: number;
    currency?: string;
  } | null;
  categories?: {
    location?: string;
    department?: string;
    team?: string;
    commitment?: string;
    level?: string;
  } | null;
};

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching lever slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "lever",
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`lever slug not found: ${slug}`, "lever", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `lever responded ${res.status} for slug ${slug}`,
      "lever",
      res.status,
    );
  }
  const data = await readVendorJson<unknown>(res, "lever");
  const postings = Array.isArray(data) ? (data as RawLeverPosting[]) : [];
  return postings.map(normalizePosting).filter((p): p is AtsRole => p !== null);
}

function normalizePosting(raw: RawLeverPosting): AtsRole | null {
  if (!raw.id || !raw.text || !raw.hostedUrl) return null;
  const cat = raw.categories ?? null;
  // Lever splits "department" and "team"; both are useful for the user's
  // mental model of where the role sits. Show both, deduped.
  const departments = Array.from(
    new Set(
      [cat?.department, cat?.team]
        .filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  );
  const postedAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? new Date(raw.createdAt)
      : null;
  // `descriptionPlain` is what we want — Lever already strips HTML. Fall
  // back to `description` (HTML) only if the plain field is missing.
  const jdText = raw.descriptionPlain?.trim() ?? stripBasicHtml(raw.description ?? "");
  return {
    externalRoleId: raw.id,
    title: raw.text.trim(),
    location: typeof cat?.location === "string" ? cat.location : null,
    departments,
    absoluteUrl: raw.hostedUrl,
    jdText,
    postedAt,
    compensation: formatLeverComp(raw),
  };
}

// Prefer Lever's human-readable salary string. Fall back to the structured
// range only when both bounds look like annual figures (≥ 1000) so we don't
// mis-format hourly/odd values; otherwise leave it to the JD-text scrape.
function formatLeverComp(raw: RawLeverPosting): string | null {
  const desc = raw.salaryDescriptionPlain?.trim();
  if (desc) return desc;
  const sr = raw.salaryRange;
  if (
    sr &&
    typeof sr.min === "number" &&
    typeof sr.max === "number" &&
    sr.min >= 1000 &&
    sr.max >= 1000
  ) {
    const fmt = (n: number) => `$${n.toLocaleString("en-US")}`;
    return `${fmt(sr.min)} – ${fmt(sr.max)}`;
  }
  return null;
}

// Minimal HTML strip for the rare case where Lever returns a posting
// without `descriptionPlain`. Not as thorough as the Greenhouse pass
// because Lever's HTML is simpler and this is a fallback.
function stripBasicHtml(html: string): string {
  if (!html) return "";
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function boardUrl(slug: string): string {
  return `https://jobs.lever.co/${slug}`;
}

// Lever's JSON API returns `200 []` for unknown slugs — indistinguishable
// from a real customer with zero open postings. The public HTML board
// page properly 404s for non-customers, so HEAD that as a tiebreaker.
async function verifySlugExists(slug: string): Promise<boolean | null> {
  try {
    const res = await fetch(boardUrl(slug), {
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

export const leverAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["spotify", "ro"],
  vendor: "lever",
  displayName: "Lever",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists,
};
