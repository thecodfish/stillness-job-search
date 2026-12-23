// CareerPuck (AZI-298). A CareerPuck board lives at
//
//   https://app.careerpuck.com/job-board/<permalink>[/job/<id>]
//
// The board page is a client-side app that loads every posting, with its
// full JD, from one public, anonymous call:
//
//   GET https://api.careerpuck.com/v1/public/job-boards/<permalink>
//   -> { jobs: [ { id, status, title, publicUrl, applyUrl, location,
//                  postedAt, content, workplaceType, ... } ], employerProfile }
//
// `content` is entity-escaped HTML (punctuation too: &semi; &comma; &lpar;).
// Rows whose status is not "public" are skipped. No pagination.
//
// Endpoint and payload shape learned from career-ops (providers/careerpuck.mjs,
// MIT, (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only api.careerpuck.com is fetched. Posting links (the CareerPuck
// page, or the employer's own apply link on another ATS) are stored, never
// fetched.

import { dateOf, htmlText, httpsUrl, idOf, str, vendorJson } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "careerpuck";
const APP_HOST = "app.careerpuck.com";
const API = "https://api.careerpuck.com/v1/public/job-boards/";
const PERMALINK_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const MAX_ROLES = 300;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== APP_HOST) return null;
  const m = url.pathname.match(/^\/job-board\/([^/]+)(?:\/job\/([^/]+))?/);
  if (!m || !PERMALINK_RE.test(m[1])) return null;
  return { slug: m[1], jobId: m[2] && /^[A-Za-z0-9_-]+$/.test(m[2]) ? m[2] : null };
}

function boardUrl(slug: string): string {
  return `https://${APP_HOST}/job-board/${encodeURIComponent(slug)}`;
}

/** Parse the public job-board response. Exported for tests. */
export function parseCareerPuckBoard(json: unknown): AtsRole[] {
  const jobs = json && typeof json === "object" ? (json as { jobs?: unknown }).jobs : null;
  if (!Array.isArray(jobs)) throw new AtsFetchError("careerpuck: response has no jobs array", VENDOR);
  const roles: AtsRole[] = [];
  for (const j of jobs as Record<string, unknown>[]) {
    if (!j || typeof j !== "object") continue;
    if (str(j.status).toLowerCase() !== "public") continue;
    const title = str(j.title);
    const link = httpsUrl(j.publicUrl, (h) => h === APP_HOST) ?? httpsUrl(j.applyUrl);
    if (!title || !link) continue;
    const workplace = str(j.workplaceType).toLowerCase();
    let location = str(j.location) || null;
    if (workplace === "remote" && !/\bremote\b/i.test(location ?? "")) {
      location = location ? `${location} · Remote` : "Remote";
    }
    roles.push({
      externalRoleId: idOf(j.id) || str(j.requisitionId) || link,
      title,
      location,
      departments: str(j.department) ? [str(j.department)] : [],
      absoluteUrl: link,
      jdText: htmlText(j.content),
      postedAt: dateOf(j.postedAt),
    });
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!PERMALINK_RE.test(slug)) throw new AtsFetchError(`careerpuck permalink malformed: ${slug}`, VENDOR);
  const json = await vendorJson<unknown>(VENDOR, `${API}${encodeURIComponent(slug)}`, { label: slug });
  const roles = parseCareerPuckBoard(json);
  return roles.length > MAX_ROLES ? markTruncated(roles.slice(0, MAX_ROLES)) : roles;
}

export const careerpuckAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["avalara", "lyft"],
  vendor: VENDOR,
  displayName: "CareerPuck",
  parseUrl,
  fetchJobs,
  boardUrl,
};
