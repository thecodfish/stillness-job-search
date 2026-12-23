// ADP Workforce Now career centers (AZI-298). A career center lives at
//
//   https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html
//     ?cid=<client GUID>&ccId=<career center id>[&lang=..]
//
// and reads from a public, no-auth API on the same host:
//
//   GET /mascsr/default/careercenter/public/events/staffing/v1/job-requisitions
//       ?cid&ccId&$skip=<one-based>&$top=20&lang=en_US&locale=en_US
//   -> { jobRequisitions: [ { itemID, requisitionTitle, postDate?,
//          requisitionLocations: [ { nameCode: { shortName }, address } ],
//          customFieldGroup: { stringFields: [ { nameCode: { codeValue:
//          "ExternalJobID" }, stringValue } ], dateFields: [...] } } ],
//        meta: { totalNumber } }
//
// $skip is one-based and advances by the rows actually returned. The list has
// no JD; fetchRoleDetail reads `requisitionDescription` from
// .../job-requisitions/<itemID>. The slug is "<cid>/<ccId>".
//
// Endpoints and payloads learned from career-ops
// (providers/adp-workforcenow.mjs, MIT, (c) 2026 Santiago Fernández de
// Valderrama); see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only workforcenow.adp.com is fetched, redirects refused.

import { dateOf, htmlText, joinLocations, place, sleep, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "adpwfn";
const HOST = "workforcenow.adp.com";
const API = `https://${HOST}/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions`;
const PAGE = `https://${HOST}/mascsr/default/mdf/recruitment/recruitment.html`;
const CID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CCID_RE = /^[0-9_]{1,40}$/;
const ITEM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_SIZE = 20;
const MAX_PAGES = 15;
const MAX_ROLES = 300;

type Center = { cid: string; ccId: string };

function decodeSlug(slug: string): Center | null {
  const [cid, ccId, ...rest] = slug.split("/");
  if (rest.length || !CID_RE.test(cid ?? "") || !CCID_RE.test(ccId ?? "")) return null;
  return { cid: cid.toLowerCase(), ccId };
}

function query(c: Center): string {
  return `cid=${c.cid}&ccId=${c.ccId}`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST) return null;
  if (!url.pathname.toLowerCase().startsWith("/mascsr/")) return null;
  const cid = url.searchParams.get("cid") ?? "";
  // Some saved links carry the default career center only implicitly.
  const ccId = url.searchParams.get("ccId") ?? url.searchParams.get("amp;ccId") ?? "19000101_000001";
  const slug = `${cid.toLowerCase()}/${ccId}`;
  if (!decodeSlug(slug)) return null;
  const job = url.searchParams.get("jwId");
  return { slug, jobId: job && ITEM_RE.test(job) ? job : null };
}

function boardUrl(slug: string): string {
  const c = decodeSlug(slug);
  return c ? `${PAGE}?${query(c)}&lang=en_US` : PAGE;
}

function field(group: unknown, kind: "stringFields" | "dateFields", code: string): Record<string, unknown> | null {
  const list = (group as Record<string, unknown> | null)?.[kind];
  if (!Array.isArray(list)) return null;
  return (
    (list as Record<string, unknown>[]).find(
      (f) => (f?.nameCode as { codeValue?: unknown } | undefined)?.codeValue === code,
    ) ?? null
  );
}

function postingUrl(c: Center, itemId: string, externalId: string): string {
  const jobId = externalId && ITEM_RE.test(externalId) ? externalId : itemId;
  return `${PAGE}?${query(c)}&lang=en_US&type=JS&jobId=${encodeURIComponent(jobId)}&jwId=${encodeURIComponent(itemId)}`;
}

/** Parse one job-requisitions page. Exported for tests. */
export function parseAdpWfnPage(c: Center, json: unknown): { roles: AtsRole[]; rows: number; total: number | null } {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new AtsFetchError("adpwfn: unrecognized job-requisitions response", VENDOR);
  }
  const page = json as { jobRequisitions?: unknown; meta?: { totalNumber?: unknown } };
  const total = typeof page.meta?.totalNumber === "number" ? page.meta.totalNumber : null;
  if (!Array.isArray(page.jobRequisitions)) {
    // An empty career center answers with meta only.
    if (total === 0) return { roles: [], rows: 0, total };
    throw new AtsFetchError("adpwfn: response has no jobRequisitions array", VENDOR);
  }
  const roles: AtsRole[] = [];
  for (const job of page.jobRequisitions as Record<string, unknown>[]) {
    if (!job || typeof job !== "object") continue;
    const itemId = str(job.itemID);
    const title = str(job.requisitionTitle);
    if (!itemId || !title || !ITEM_RE.test(itemId)) continue;
    const ext = str(field(job.customFieldGroup, "stringFields", "ExternalJobID")?.stringValue);
    const locs = Array.isArray(job.requisitionLocations)
      ? (job.requisitionLocations as Record<string, unknown>[]).map((l) => {
          const nc = (l?.nameCode ?? {}) as { shortName?: unknown; longName?: unknown };
          const a = (l?.address ?? {}) as {
            cityName?: unknown;
            countrySubdivisionLevel1?: { codeValue?: unknown };
            country?: { codeValue?: unknown };
          };
          return (
            str(nc.shortName) ||
            str(nc.longName) ||
            place(a.cityName, a.countrySubdivisionLevel1?.codeValue, a.country?.codeValue)
          );
        })
      : [];
    roles.push({
      externalRoleId: itemId,
      title,
      location: joinLocations(locs),
      departments: [],
      absoluteUrl: postingUrl(c, itemId, ext),
      jdText: "",
      postedAt: dateOf(job.postDate) ?? dateOf(field(job.customFieldGroup, "dateFields", "PostingDate")?.dateValue),
    });
  }
  return { roles, rows: page.jobRequisitions.length, total };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const c = decodeSlug(slug);
  if (!c) throw new AtsFetchError(`adpwfn slug malformed: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let skip = 1; // one-based
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(250);
    const json = await vendorJson<unknown>(
      VENDOR,
      `${API}?${query(c)}&$skip=${skip}&$top=${PAGE_SIZE}&lang=en_US&locale=en_US`,
      { label: `${c.cid} page ${page + 1}` },
    );
    const { roles: batch, rows, total } = parseAdpWfnPage(c, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    skip += rows;
    if (rows === 0 || added === 0 || (total !== null ? skip > total : rows < PAGE_SIZE)) {
      return roles.slice(0, MAX_ROLES);
    }
  }
  return markTruncated(roles.slice(0, MAX_ROLES));
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  const c = parsed && decodeSlug(parsed.slug);
  if (!parsed?.jobId || !c) return null;
  try {
    const json = await vendorJson<{ requisitionDescription?: unknown }>(
      VENDOR,
      `${API}/${encodeURIComponent(parsed.jobId)}?${query(c)}&lang=en_US&locale=en_US`,
      { label: `${c.cid} posting ${parsed.jobId}` },
    );
    const jdText = htmlText(json?.requisitionDescription);
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const adpwfnAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: [
    "1dcd2925-907c-4887-a661-50e303514cc2/19000101_000001",
    "a9401484-8017-4771-aac5-f519238232c4/19000101_000001",
  ],
  vendor: VENDOR,
  displayName: "ADP Workforce Now",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
