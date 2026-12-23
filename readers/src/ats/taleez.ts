// Taleez (AZI-299), a French ATS. A board lives at https://<tenant>.taleez.com
// and its careers site reads every published job from one public endpoint:
//
//   GET https://<tenant>.taleez.com/api/careez
//   { jobs: [{ id, label, slug, location: { city, region, country },
//     remote, creationDate, publishDate, lang }] }
//
// No paging. The list has no JD. Each posting's public page is
// https://taleez.com/apply/<slug>, on Taleez's main domain, and it serves a
// schema.org JobPosting, which fetchRoleDetail reads for scoring.
//
// Endpoint and payload learned from career-ops (providers/taleez.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only <tenant>.taleez.com and taleez.com/apply/ are fetched,
// redirects refused.

import {
  dateOf,
  idOf,
  inlineText,
  jsonLdJobDescription,
  place,
  str,
  vendorFetch,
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

const VENDOR = "taleez";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "app",
  "api",
  "blog",
  "files",
  "static",
  "help",
  "aide",
  "status",
]);
const JOB_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const APPLY = "https://taleez.com/apply/";
const MAX_ROLES = 1000;
const COUNTRIES: Record<string, string> = {
  FR: "France",
  BE: "Belgium",
  CH: "Switzerland",
  LU: "Luxembourg",
  CA: "Canada",
  ES: "Spain",
  DE: "Germany",
  GB: "United Kingdom",
  IT: "Italy",
  NL: "Netherlands",
  PT: "Portugal",
  MA: "Morocco",
  TN: "Tunisia",
  US: "United States",
  IE: "Ireland",
};

const validTenant = (t: string) => TENANT_RE.test(t) && !RESERVED.has(t);

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.taleez\.com$/);
  if (!m || !validTenant(m[1])) return null;
  return { slug: m[1], jobId: null };
}

function boardUrl(slug: string): string {
  return `https://${slug}.taleez.com/`;
}

type Job = {
  id?: unknown;
  label?: unknown;
  slug?: unknown;
  location?: { city?: unknown; region?: unknown; country?: unknown } | null;
  remote?: unknown;
  creationDate?: unknown;
  publishDate?: unknown;
};

/** Map one job to a role. Exported for tests. */
export function taleezRole(j: Job): AtsRole | null {
  const id = idOf(j?.id);
  const title = inlineText(j?.label);
  const slug = str(j?.slug);
  if (!/^\d{1,15}$/.test(id) || !title || !JOB_SLUG_RE.test(slug)) return null;
  const l = j.location && typeof j.location === "object" ? j.location : null;
  const country = str(l?.country);
  const base = l
    ? place(l.city, l.region, COUNTRIES[country.toUpperCase()] ?? country)
    : "";
  const location =
    j.remote === true && !/remote/i.test(base) ? place(base, "Remote") : base;
  return {
    externalRoleId: id,
    title,
    location: location || null,
    departments: [],
    absoluteUrl: APPLY + slug,
    jdText: "",
    postedAt: dateOf(j.creationDate) ?? dateOf(j.publishDate),
  };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (!validTenant(slug))
    throw new AtsFetchError(`taleez slug malformed: ${slug}`, VENDOR);
  const json = await vendorJson<{ jobs?: unknown }>(
    VENDOR,
    `https://${slug}.taleez.com/api/careez`,
    {
      label: `${slug} careers site`,
    },
  );
  if (!json || typeof json !== "object" || !Array.isArray(json.jobs)) {
    throw new AtsFetchError(`taleez: ${slug} answer has no jobs list`, VENDOR);
  }
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const j of json.jobs as Job[]) {
    const role = j && typeof j === "object" ? taleezRole(j) : null;
    if (!role || seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    roles.push(role);
    if (roles.length >= MAX_ROLES) return markTruncated(roles);
  }
  return roles;
}

async function fetchRoleDetail(
  absoluteUrl: string,
): Promise<{ jdText: string } | null> {
  if (!absoluteUrl.startsWith(APPLY)) return null;
  const jobSlug = absoluteUrl.slice(APPLY.length);
  if (!JOB_SLUG_RE.test(jobSlug)) return null;
  try {
    const res = await vendorFetch(VENDOR, APPLY + jobSlug, {
      label: `posting ${jobSlug}`,
      headers: { accept: "text/html" },
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

export const taleezAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["animalis", "liberty-rider"],
  vendor: VENDOR,
  displayName: "Taleez",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
