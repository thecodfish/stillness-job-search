// softgarden (AZI-299). Each customer has a hosted job widget at
// https://<tenant>.softgarden.io/<lang>/widgets/jobs that companies embed in
// their own career sites. Fetched directly it is a plain server-rendered page
// listing every posting:
//
//   <div class="matchElement" id="job_id_<id>">
//     <div class="matchValue date">04.07.26</div>
//     <div class="matchValue title"><a href="../../job/<id>/<slug>?…">Title</a></div>
//     <div class="matchValue ProjectGeoLocationCity">
//       <span class="location-view-item">City</span></div>
//   </div>
//
// Links are relative to the widget path. Dates are the locale's short form
// (D.M.YY with dots, M/D/YY with slashes). The list carries no description,
// so softgarden roles are not scored. The German widget is read; postings are
// the same in every language.
//
// Flow and markup learned from career-ops (providers/softgarden.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <tenant>.softgarden.io is fetched, redirects refused. Posting
// links must resolve to the same tenant host.

import {
  decodeEntities,
  inlineText,
  joinLocations,
  vendorText,
} from "./http-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "softgarden";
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
  "certificate",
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
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.softgarden\.io$/);
  if (!m || !validSlug(m[1])) return null;
  const job = url.pathname.match(/^\/job\/(\d{1,15})(?:\/|$)/);
  return { slug: m[1], jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  return `https://${slug}.softgarden.io/`;
}

/** A widget short date (D.M.YY or M/D/YY) at UTC midnight, or null. Exported for tests. */
export function softgardenDate(raw: string): Date | null {
  const slash = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  const dot = raw.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/);
  const parts = slash
    ? [slash[1], slash[2], slash[3]]
    : dot
      ? [dot[2], dot[1], dot[3]]
      : null;
  if (!parts) return null;
  const [month, day] = [Number(parts[0]), Number(parts[1])];
  const year =
    parts[2].length === 2 ? 2000 + Number(parts[2]) : Number(parts[2]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d : null;
}

/** Parse the widget page. Exported for tests. */
export function parseSoftgardenWidget(html: string, slug: string): AtsRole[] {
  const widgetUrl = `https://${slug}.softgarden.io/de/widgets/jobs`;
  const host = `${slug}.softgarden.io`;
  const blocks = html
    .split(/<div\s+class=["']matchElement["']\s+id=["']job_id_/)
    .slice(1);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const id = /^(\d{1,15})["']/.exec(block)?.[1];
    if (!id || seen.has(id)) continue;
    const link =
      /<a\s[^>]*href=["']([^"']*\/job\/\d+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/i.exec(
        block,
      );
    if (!link) continue;
    const title = inlineText(link[2]);
    let url: URL;
    try {
      url = new URL(decodeEntities(link[1]), widgetUrl);
    } catch {
      continue;
    }
    if (
      !title ||
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== host ||
      url.username
    )
      continue;
    const cities = [
      ...block.matchAll(
        /class=["']location-view-item["'][^>]*>([\s\S]*?)<\/span>/gi,
      ),
    ].map((m) => inlineText(m[1]));
    const date = /class=["']matchValue date["'][^>]*>([\s\S]*?)<\/div>/i.exec(
      block,
    )?.[1];
    seen.add(id);
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(cities),
      departments: [],
      absoluteUrl: url.href,
      jdText: "",
      postedAt: date ? softgardenDate(inlineText(date)) : null,
    });
  }
  if (blocks.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `softgarden: ${slug} widget lists postings but none could be read`,
      VENDOR,
    );
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`softgarden slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(
    VENDOR,
    `https://${slug}.softgarden.io/de/widgets/jobs`,
    {
      label: `${slug} job widget`,
      headers: { accept: "text/html" },
    },
  );
  if (!/<\/html\s*>/i.test(html)) {
    throw new AtsFetchError(
      `softgarden: ${slug} job widget page was cut short`,
      VENDOR,
    );
  }
  const roles = parseSoftgardenWidget(html, slug);
  return roles.length > MAX_ROLES
    ? markTruncated(roles.slice(0, MAX_ROLES))
    : roles;
}

export const softgardenAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["renk-group", "infodas"],
  vendor: VENDOR,
  displayName: "softgarden",
  parseUrl,
  fetchJobs,
  boardUrl,
};
