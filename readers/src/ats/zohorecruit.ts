// Zoho Recruit (AZI-298). A board lives at
//
//   https://<tenant>.zohorecruit.<tld>/jobs/Careers[/<id>]
//
// where <tld> is one of Zoho's regional domains. The slug is the full host
// ("acme.zohorecruit.com"), so a tenant on .eu or .com.au keeps its region.
//
// The career site is server-rendered: the whole board sits in the list page
// as <input type="hidden" id="jobs" value="[...]">, a JSON array with its
// quotes entity-escaped, each record carrying Job_Description. One request
// per board. A page with no id="jobs" input is an unknown tenant or the
// legacy career site (Zoho answers those 200), so it throws rather than
// reading as an empty board. Records with Is_Locked true or Publish false
// show as filled and are skipped.
//
// Page shape learned from career-ops (providers/zoho-recruit.mjs, MIT, (c)
// 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md. This is
// a fresh implementation.
//
// SSRF: only <tenant>.zohorecruit.<regional tld> is fetched, redirects
// refused.

import { dateOf, decodeEntities, htmlText, idOf, place, str, vendorText } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "zohorecruit";
const HOST_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.zohorecruit\.(?:com|ca|eu|in|com\.au|jp|sa|com\.cn)$/;
const RESERVED = new Set(["www", "api", "help", "static", "accounts"]);
const BOARD_PATH = "/jobs/Careers";
const MAX_ROLES = 1000;

function validHost(h: string): boolean {
  const m = h.match(HOST_RE);
  return !!m && !RESERVED.has(m[1]);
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
  if (!validHost(host)) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0]?.toLowerCase() === "jobs" && segs[1]?.toLowerCase() === "careers" && /^\d{1,30}$/.test(segs[2] ?? "") ? segs[2] : null;
  return { slug: host, jobId };
}

function boardUrl(slug: string): string {
  return `https://${slug}${BOARD_PATH}`;
}

const INPUT_RE = /<input\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

/** The raw records from the list page's id="jobs" input. Exported for tests. */
export function extractZohoRecords(html: string): unknown[] {
  if (typeof html !== "string" || !html.trim()) throw new AtsFetchError("zohorecruit: empty careers page", VENDOR);
  let value: string | null = null;
  for (const [tag] of html.matchAll(INPUT_RE)) {
    if (!/\sid\s*=\s*["']?jobs["'\s/>]/i.test(tag)) continue;
    const attr = tag.match(/\svalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    value = attr ? (attr[1] ?? attr[2] ?? "") : "";
    break;
  }
  if (value === null) {
    throw new AtsFetchError("zohorecruit: no jobs list on the careers page (unknown tenant or legacy site)", VENDOR);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeEntities(value));
  } catch {
    throw new AtsFetchError("zohorecruit: jobs list is not JSON", VENDOR);
  }
  if (!Array.isArray(parsed)) throw new AtsFetchError("zohorecruit: jobs list is not an array", VENDOR);
  return parsed;
}

type ZohoRecord = {
  id?: unknown;
  Posting_Title?: unknown;
  Job_Opening_Name?: unknown;
  City?: unknown;
  State?: unknown;
  Country?: unknown;
  Remote_Job?: unknown;
  Date_Opened?: unknown;
  Job_Description?: unknown;
  Industry?: unknown;
  Is_Locked?: unknown;
  Publish?: unknown;
};

/** Map the list records to roles. Exported for tests. */
export function parseZohoRecords(records: unknown[], host: string): AtsRole[] {
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const r of records as ZohoRecord[]) {
    if (!r || typeof r !== "object" || r.Is_Locked === true || r.Publish === false) continue;
    const id = idOf(r.id);
    const title = str(r.Posting_Title) || str(r.Job_Opening_Name);
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const where = place(r.City, r.State, r.Country);
    const location = r.Remote_Job === true ? (where ? `${where} (Remote)` : "Remote") : where || null;
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: `https://${host}${BOARD_PATH}/${id}`,
      jdText: htmlText(r.Job_Description),
      postedAt: dateOf(r.Date_Opened),
    });
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validHost(slug)) throw new AtsFetchError(`zohorecruit slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(VENDOR, boardUrl(slug), { label: `${slug} careers page`, headers: { accept: "text/html" } });
  const roles = parseZohoRecords(extractZohoRecords(html), slug);
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

export const zohorecruitAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["qrcgroup.zohorecruit.com", "greathirehr.zohorecruit.com"],
  vendor: VENDOR,
  displayName: "Zoho Recruit",
  parseUrl,
  fetchJobs,
  boardUrl,
};
