// Darwinbox (AZI-301). An HR platform used by many large employers in India.
// Each tenant's career site lives on its own host, with a company id in the
// path (`main` on most tenants):
//
//   https://<tenant>.darwinbox.in/ms/candidatev2/<companyId>/careers/allJobs
//   (or the same on <tenant>.darwinbox.com)
//
// The site reads a public JSON endpoint on the same host, 50 rows a page,
// each row carrying the full JD:
//
//   POST /ms/candidateapi/job/alljobs?companyId=<companyId>
//        { companyId, page, sort_option: "new", limit: 50 }
//   { status: "success", data: [{ id, title, jd, locations,
//     tool_tip_locations, posted_on, created_on, ... }], job_counts }
//
// The company id is required: a tenant asked with the wrong id answers with
// an empty success, so a bare tenant host is not claimed.
//
// The slug is "<tenant>.<in|com>/<companyId>".
//
// Endpoint and payload learned from career-ops (providers/darwinbox.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see
// THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <tenant>.darwinbox.in and <tenant>.darwinbox.com are fetched,
// redirects refused. Posting links are built from the row id.

import {
  dateOf,
  htmlText,
  idOf,
  inlineText,
  joinLocations,
  sleep,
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

const VENDOR = "darwinbox";
const SLUG_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.(in|com)\/([A-Za-z0-9_-]{1,40})$/;
const RESERVED = new Set(["www", "app", "api", "help", "blog", "status", "explore"]);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const PAGE_DELAY_MS = 200;

type Board = { host: string; companyId: string };

/** The slug's host and company id, or null. Exported for tests. */
export function darwinboxBoard(slug: string): Board | null {
  const m = SLUG_RE.exec(slug);
  if (!m || RESERVED.has(m[1])) return null;
  return { host: `${m[1]}.darwinbox.${m[2]}`, companyId: m[3] };
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.darwinbox\.(in|com)$/);
  const path = url.pathname.match(/^\/ms\/candidatev2\/([A-Za-z0-9_-]{1,40})\/careers(?:\/|$)/);
  if (!host || !path) return null;
  // The company id keeps its case: the API may read it exactly.
  const slug = `${host[1]}.${host[2]}/${path[1]}`;
  if (!darwinboxBoard(slug)) return null;
  const job = url.pathname.match(/\/jobDetails\/([A-Za-z0-9_-]{1,64})(?:\/|$)/i);
  return { slug, jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  const b = darwinboxBoard(slug);
  return b ? `https://${b.host}/ms/candidatev2/${b.companyId}/careers/allJobs` : "";
}

type Row = {
  id?: unknown;
  title?: unknown;
  jd?: unknown;
  locations?: unknown;
  tool_tip_locations?: unknown;
  posted_on?: unknown;
  created_on?: unknown;
  department?: unknown;
};

/** Map one row to a role. Exported for tests. */
export function darwinboxRole(row: Row, b: Board): AtsRole | null {
  const id = idOf(row?.id);
  const title = inlineText(row?.title);
  if (!ID_RE.test(id) || !title) return null;
  const tips = Array.isArray(row.tool_tip_locations) ? row.tool_tip_locations : [];
  // `locations` reads "Multiple Locations" on a multi-site posting, so it is
  // only the fallback.
  const places = (tips.length ? tips : [row.locations])
    .map((l) => inlineText(l).replace(/ ,/g, ","))
    .filter(Boolean);
  const posted = dateOf(row.posted_on) ?? dateOf(row.created_on);
  return {
    externalRoleId: id,
    title,
    location: joinLocations([...new Set(places)]),
    departments: [inlineText(row.department)].filter(Boolean),
    absoluteUrl: `https://${b.host}/ms/candidatev2/${b.companyId}/careers/jobDetails/${id}`,
    jdText: htmlText(row.jd),
    postedAt: posted && !Number.isNaN(posted.getTime()) ? posted : null,
  };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const b = darwinboxBoard(slug);
  if (!b) throw new AtsFetchError(`darwinbox slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(PAGE_DELAY_MS);
    const json = await vendorJson<{ status?: unknown; data?: unknown }>(
      VENDOR,
      `https://${b.host}/ms/candidateapi/job/alljobs?companyId=${encodeURIComponent(b.companyId)}`,
      {
        label: `${slug} page ${page}`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyId: b.companyId,
          page,
          sort_option: "new",
          limit: PAGE_SIZE,
        }),
      },
    );
    if (json?.status !== "success" || !Array.isArray(json.data)) {
      throw new AtsFetchError(
        `darwinbox: ${slug} page ${page} is not a job list`,
        VENDOR,
      );
    }
    for (const row of json.data as Row[]) {
      const role = row && typeof row === "object" ? darwinboxRole(row, b) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
    // Rows sent, not rows kept: one bad row doesn't end the board early.
    if (json.data.length < PAGE_SIZE) return roles;
  }
  return markTruncated(roles);
}

export const darwinboxAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["myjsw.in/main", "1mg.in/main"],
  vendor: VENDOR,
  displayName: "Darwinbox",
  parseUrl,
  fetchJobs,
  boardUrl,
};
