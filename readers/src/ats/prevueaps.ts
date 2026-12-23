// PrevueAPS (AZI-298), isolved's Canadian hiring platform. A board lives at
// https://<tenant>.prevueaps.ca/jobs/ (postings at /jobs/<id>). The slug is
// the tenant. Reading is shared with ApplicantPro in isolved-core.ts.
//
// SSRF: only <tenant>.prevueaps.ca is fetched (one DNS label), redirects
// refused.

import { ISOLVED_TENANT_RE, fetchIsolvedBoard, fetchIsolvedDetail } from "./isolved-core";
import { type AtsAdapter, type AtsRoleList, type AtsUrlParts, AtsFetchError } from "./types";

const VENDOR = "prevueaps";
// The display flags PrevueAPS's own jobs page sends (career-ops prevueaps.mjs).
const GET_PARAMS = {
  showDate: true,
  showLocation: true,
  showEmploymentType: true,
  showCategory: true,
  showClassification: true,
  showWorkplaceType: true,
  customCategoryTitle: "",
};
const RESERVED = new Set(["www", "api", "app", "admin", "static", "help", "support"]);

function validTenant(t: string): boolean {
  return ISOLVED_TENANT_RE.test(t) && !RESERVED.has(t);
}

function origin(tenant: string): string {
  return `https://${tenant}.prevueaps.ca`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.prevueaps\.ca$/);
  if (!m || !validTenant(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "jobs" && /^\d{1,12}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}

function boardUrl(slug: string): string {
  return `${origin(slug)}/jobs/`;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validTenant(slug)) throw new AtsFetchError(`prevueaps slug malformed: ${slug}`, VENDOR);
  return fetchIsolvedBoard(VENDOR, origin(slug), slug, GET_PARAMS);
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  return fetchIsolvedDetail(VENDOR, `${origin(parsed.slug)}/jobs/${parsed.jobId}`);
}

export const prevueapsAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["communitylivingbc", "princegeorgejobs"],
  vendor: VENDOR,
  displayName: "PrevueAPS",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
