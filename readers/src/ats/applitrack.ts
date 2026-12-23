// Frontline AppliTrack (AZI-300). K-12 school districts, one per path:
//
//   https://www.applitrack.com/<district>/onlineapp/
//
// The board's whole vacancy list, with each posting's full text, comes back
// in one request as a script that writes HTML:
//
//   GET https://www.applitrack.com/<district>/onlineapp/jobpostings/Output.asp?all=1
//
// Quotes inside it are backslash-escaped. Each posting opens with
// `<table class='title'>` holding the title (`<td id='wrapword'>`) and
// `JobID: <n>`; its fields follow as
// `<span class="label">Location:</span> … <span class="normal">…</span>`.
// The posting's own text is in the same block, so AppliTrack roles carry a
// JD and are scored. The script is served as Windows-1252, so a non-ASCII
// character decodes to the replacement character and is dropped.
//
// Endpoint and markup learned from career-ops (providers/applitrack.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see
// THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only www.applitrack.com is fetched, redirects refused. Posting links
// are built from the numeric JobID, never taken from the page.

import { htmlText, inlineText, vendorText } from "./http-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "applitrack";
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED = new Set(["olauserdocs", "onlineapp"]);
const MAX_ROLES = 1000;

const validSlug = (s: string) => SLUG_RE.test(s) && !RESERVED.has(s);
const baseOf = (slug: string) => `https://www.applitrack.com/${slug}/onlineapp`;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "www.applitrack.com" && host !== "applitrack.com") return null;
  const slug = (url.pathname.split("/").filter(Boolean)[0] ?? "").toLowerCase();
  if (!validSlug(slug)) return null;
  const id = url.searchParams.get("AppliTrackJobId") ?? url.searchParams.get("applitrackjobid");
  return { slug, jobId: id && /^\d{1,10}$/.test(id) ? id : null };
}

function boardUrl(slug: string): string {
  return validSlug(slug) ? `${baseOf(slug)}/default.aspx` : "";
}

const postingUrl = (slug: string, id: string) =>
  `${baseOf(slug)}/default.aspx?AppliTrackJobId=${id}&AppliTrackLayoutMode=detail&AppliTrackViewPosting=1`;

const clean = (s: string) => s.replace(/�/g, "");

/** "9/21/2026" at UTC midnight, or null. Exported for tests. */
export function applitrackDate(raw: string): Date | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d : null;
}

/** Parse an Output.asp script. Exported for tests. */
export function parseApplitrackOutput(body: string, slug: string): AtsRole[] {
  if (!body.trim()) return [];
  if (!body.includes("function applyFor")) {
    throw new AtsFetchError(
      `applitrack: ${slug} answer is not an AppliTrack job list`,
      VENDOR,
    );
  }
  const html = clean(body.replace(/\\'/g, "'").replace(/\\"/g, '"'));
  const blocks = html.split(/<table\s+class=['"]title['"]/i).slice(1);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const id = /JobID:\s*(\d{1,10})\b/i.exec(block)?.[1];
    const title = inlineText(
      /<td\s+id=['"]wrapword['"][^>]*>([\s\S]*?)<\/td>/i.exec(block)?.[1] ?? "",
    );
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const field = (name: string) =>
      inlineText(
        new RegExp(
          `${name}:\\s*</span>[\\s\\S]*?<span\\s+class=['"]normal['"][^>]*>([\\s\\S]*?)</span>`,
          "i",
        ).exec(block)?.[1] ?? "",
      );
    // The posting's text: the block minus its title table and scripts.
    const bodyHtml = block
      .replace(/^[\s\S]*?<\/table>/i, "")
      .replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ");
    roles.push({
      externalRoleId: id,
      title,
      location: field("Location") || null,
      departments: [field("Position Type")].filter(Boolean),
      absoluteUrl: postingUrl(slug, id),
      jdText: htmlText(bodyHtml),
      postedAt: applitrackDate(field("Date Posted")),
    });
  }
  if (blocks.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `applitrack: ${slug} list has postings but none could be read`,
      VENDOR,
    );
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`applitrack slug malformed: ${slug}`, VENDOR);
  const body = await vendorText(
    VENDOR,
    `${baseOf(slug)}/jobpostings/Output.asp?all=1`,
    { label: `${slug} job list`, headers: { accept: "text/html, */*" } },
  );
  const roles = parseApplitrackOutput(body, slug);
  return roles.length > MAX_ROLES
    ? markTruncated(roles.slice(0, MAX_ROLES))
    : roles;
}

export const applitrackAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["camas", "d233"],
  vendor: VENDOR,
  displayName: "Frontline AppliTrack",
  parseUrl,
  fetchJobs,
  boardUrl,
};
