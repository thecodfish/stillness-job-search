// ApplicantPro (AZI-298). A board lives at https://<tenant>.applicantpro.com/jobs/
// (postings at /jobs/<id>); www.applicantpro.com/openings/<tenant> points to
// the same tenant. The slug is the tenant. Reading is shared with PrevueAPS
// in isolved-core.ts.
//
// SSRF: only <tenant>.applicantpro.com is fetched (one DNS label), redirects
// refused.

import { ISOLVED_TENANT_RE, fetchIsolvedBoard, fetchIsolvedDetail } from "./isolved-core";
import { type AtsAdapter, type AtsRoleList, type AtsUrlParts, AtsFetchError } from "./types";

const VENDOR = "applicantpro";
const RESERVED = new Set(["www", "feeds", "api", "app", "admin", "static", "help", "support", "blog"]);

function validTenant(t: string): boolean {
  return ISOLVED_TENANT_RE.test(t) && !RESERVED.has(t);
}

function origin(tenant: string): string {
  return `https://${tenant}.applicantpro.com`;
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
  const segs = url.pathname.split("/").filter(Boolean);
  if (host === "www.applicantpro.com" || host === "applicantpro.com") {
    const t = segs[0] === "openings" ? (segs[1] ?? "").toLowerCase() : "";
    return validTenant(t) ? { slug: t, jobId: null } : null;
  }
  const m = host.match(/^([a-z0-9-]+)\.applicantpro\.com$/);
  if (!m || !validTenant(m[1])) return null;
  const jobId = segs[0] === "jobs" && /^\d{1,12}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}

function boardUrl(slug: string): string {
  return `${origin(slug)}/jobs/`;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validTenant(slug)) throw new AtsFetchError(`applicantpro slug malformed: ${slug}`, VENDOR);
  return fetchIsolvedBoard(VENDOR, origin(slug), slug);
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  return fetchIsolvedDetail(VENDOR, `${origin(parsed.slug)}/jobs/${parsed.jobId}`);
}

export const applicantproAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["airbusspaceanddefense", "agtexas"],
  vendor: VENDOR,
  displayName: "ApplicantPro",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
