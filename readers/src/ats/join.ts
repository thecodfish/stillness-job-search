// JOIN, join.com (AZI-299). A board lives at https://join.com/companies/<slug>.
// Two steps:
//
//   1. GET https://join.com/companies/<slug>
//      The page embeds its company record as JSON, in
//      <script id="island-page-data"> (pageData.company.id) or, on older
//      cached builds, __NEXT_DATA__ (props.pageProps.pageData or
//      initialState). Only the numeric company id is read.
//   2. POST https://join.com/candidate-api/graphql, query publicJobs, the
//      call the careers page itself makes. 100 jobs a page, with
//      pageInfo.pageCount. Each job carries its full HTML body.
//
// The endpoint rate-limits across all tenants and refuses with an HTTP 200
// whose body carries a GraphQL error; any GraphQL error is a failed fetch,
// never an empty board. The link is https://join.com/companies/<slug>/<id>,
// which join.com redirects to the posting's current page.
//
// Flow and query learned from career-ops (providers/join.mjs, MIT, (c) 2026
// Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md. This is a
// fresh implementation.
//
// SSRF: only join.com is fetched, redirects refused. The slug is one path
// segment.

import {
  dateOf,
  htmlText,
  inlineText,
  sleep,
  str,
  vendorJson,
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

const VENDOR = "join";
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const RESERVED = new Set(["sitemap.xml", "search", "jobs"]);
const GRAPHQL = "https://join.com/candidate-api/graphql";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const QUERY = `query PublicJobsList($input: PublicJobsQueryInput!) {
  publicJobs(input: $input) {
    items { id title createdAt descriptionHtml workplaceType remoteType remoteRegion { name } city { cityName countryName } country { name } }
    pageInfo { pageCount }
  }
}`;

const validSlug = (s: string) =>
  SLUG_RE.test(s) && !RESERVED.has(s.toLowerCase());

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== "join.com") return null;
  const segs = url.pathname.split("/").filter(Boolean);
  if (segs[0] !== "companies" || !segs[1] || !validSlug(segs[1])) return null;
  const job = /^(\d{1,15})(?:-|$)/.exec(segs[2] ?? "");
  return { slug: segs[1], jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  return `https://join.com/companies/${slug}`;
}

function scriptJson(html: string, re: RegExp): unknown {
  const m = re.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** The numeric company id embedded in a careers page, or null. Exported for tests. */
export function extractJoinCompanyId(html: string): number | null {
  const candidates = [
    scriptJson(
      html,
      /<script[^>]+\bid=["']island-page-data["'][^>]*>([\s\S]*?)<\/script>/,
    ),
    scriptJson(html, /<script[^>]+__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/),
  ];
  for (const data of candidates) {
    const d = data as { props?: { pageProps?: unknown } } | null;
    const pageProps = (d?.props?.pageProps ?? d) as {
      pageData?: { company?: { id?: unknown } };
      initialState?: { company?: { id?: unknown } };
    } | null;
    const id = (pageProps?.pageData ?? pageProps?.initialState)?.company?.id;
    if (Number.isSafeInteger(id) && (id as number) > 0) return id as number;
  }
  return null;
}

type Job = {
  id?: unknown;
  title?: unknown;
  createdAt?: unknown;
  descriptionHtml?: unknown;
  workplaceType?: unknown;
  remoteType?: unknown;
  remoteRegion?: { name?: unknown } | null;
  city?: { cityName?: unknown; countryName?: unknown } | null;
  country?: { name?: unknown } | null;
};

/** Location as the careers page shows it. Exported for tests. */
export function joinLocation(j: Job): string | null {
  const city = str(j.city?.cityName);
  const country = str(j.country?.name) || str(j.city?.countryName);
  if (j.workplaceType === "REMOTE") {
    const area =
      j.remoteType === "ANYWHERE"
        ? "worldwide"
        : j.remoteType === "REGION"
          ? str(j.remoteRegion?.name)
          : country;
    return area ? `Remote (${area})` : "Remote";
  }
  const here = [city, country].filter(Boolean).join(", ");
  if (j.workplaceType === "HYBRID") return here ? `${here} (hybrid)` : "Hybrid";
  return here || null;
}

/** Map one job to a role. Exported for tests. */
export function joinRole(j: Job, slug: string): AtsRole | null {
  const id =
    Number.isSafeInteger(j?.id) && (j.id as number) > 0 ? String(j.id) : "";
  const title = inlineText(j?.title);
  if (!id || !title) return null;
  return {
    externalRoleId: id,
    title,
    location: joinLocation(j),
    departments: [],
    absoluteUrl: `https://join.com/companies/${slug}/${id}`,
    jdText: htmlText(j.descriptionHtml),
    postedAt: dateOf(j.createdAt),
  };
}

type GqlReply = {
  errors?: { message?: unknown }[];
  data?: {
    publicJobs?: { items?: unknown; pageInfo?: { pageCount?: unknown } };
  };
};

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validSlug(slug))
    throw new AtsFetchError(`join slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(VENDOR, `https://join.com/companies/${slug}`, {
    label: `${slug} careers page`,
    headers: { accept: "text/html" },
  });
  const companyId = extractJoinCompanyId(html);
  if (!companyId)
    throw new AtsFetchError(
      `join: no company id on the ${slug} careers page`,
      VENDOR,
    );

  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let pageCount = 1;
  for (let page = 1; page <= Math.min(pageCount, MAX_PAGES); page++) {
    if (page > 1) await sleep(250);
    const json = await vendorJson<GqlReply>(VENDOR, GRAPHQL, {
      label: `${slug} page ${page}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operationName: "PublicJobsList",
        query: QUERY,
        variables: {
          input: {
            companyId,
            paginationPage: { page, pageSize: PAGE_SIZE },
            filters: {},
          },
        },
      }),
    });
    if (Array.isArray(json?.errors) && json.errors.length) {
      throw new AtsFetchError(
        `join: ${slug} jobs query failed: ${str(json.errors[0]?.message).slice(0, 120) || "unknown"}`,
        VENDOR,
      );
    }
    const items = json?.data?.publicJobs?.items;
    const count = json?.data?.publicJobs?.pageInfo?.pageCount;
    if (
      !Array.isArray(items) ||
      !Number.isInteger(count) ||
      (count as number) < 0
    ) {
      throw new AtsFetchError(
        `join: ${slug} jobs answer has no items or page count`,
        VENDOR,
      );
    }
    if (items.length > 0 && (count as number) < page) {
      throw new AtsFetchError(
        `join: ${slug} page ${page} has jobs but a page count of ${count}`,
        VENDOR,
      );
    }
    pageCount = count as number;
    for (const j of items as Job[]) {
      const role = j && typeof j === "object" ? joinRole(j, slug) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
  }
  return pageCount > MAX_PAGES ? markTruncated(roles) : roles;
}

export const joinAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["1komma5grad", "flinker"],
  vendor: VENDOR,
  displayName: "JOIN",
  parseUrl,
  fetchJobs,
  boardUrl,
};
