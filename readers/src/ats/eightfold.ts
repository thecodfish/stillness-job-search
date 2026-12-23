// Eightfold AI (AZI-294). Large employers (PayPal, Morgan Stanley, ...) run
// their careers site on <tenant>.eightfold.ai. The public careers site reads
// two JSON endpoints:
//
//   GET https://<tenant>.eightfold.ai/api/pcsx/search?domain=<d>&start=<n>
//   { status, data: { count, positions: [{ id, name, locations[],
//     postedTs (epoch s), department, workLocationOption, atsJobId,
//     positionUrl }] } }                                   (10 per page)
//
//   GET https://<tenant>.eightfold.ai/api/pcsx/position_details
//       ?position_id=<id>&domain=<d>&hl=en
//   { status, data: { jobDescription (HTML), ... } }
//
// The list omits the JD, so this adapter is a detail-fetch vendor: the
// per-job-scoring layer calls fetchRoleDetail for just the roles it scores.
//
// Board:   https://<tenant>.eightfold.ai/careers?domain=<d>
// Posting: https://<tenant>.eightfold.ai/careers/job/<id>?domain=<d>
//
// Endpoints learned from career-ops (providers/eightfold.mjs, MIT, (c) 2026
// Santiago Fernández de Valderrama; see THIRD_PARTY_NOTICES.md), then
// checked against two live tenants on Dec 6, 2026: pcsx/search and
// pcsx/position_details answered; the older /api/apply/v2/jobs endpoint
// career-ops tries first did not, so it isn't used. Fresh implementation.
//
// `domain` is the employer's own domain, which Eightfold uses to pick the
// site. Board links usually carry it (?domain=morganstanley.com); when a
// link doesn't, `<tenant>.com` is assumed, which holds for the tenants seen
// so far. The slug is `<tenant>` or `<tenant>|<domain>`.
//
// SSRF: only <tenant>.eightfold.ai is ever fetched, with redirects refused.
//
// No verifySlugExists: a false there makes the self-heal pass clear a saved
// link, and Eightfold's careers page redirects in ways we haven't mapped.

import { stripJdHtml } from "./greenhouse";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  readVendorJson,
} from "./types";

const HOST_SUFFIX = ".eightfold.ai";
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const RESERVED = new Set(["www", "app", "api", "help", "docs", "support", "status", "blog"]);
const PAGE_SIZE = 10;
const MAX_ROLES = 150;
const PAGE_GAP_MS = 300;
const FETCH_TIMEOUT_MS = 10000;
const DETAIL_TIMEOUT_MS = 6000;

type EightfoldSlug = { tenant: string; domain: string };

function validTenant(t: string): boolean {
  return TENANT_RE.test(t) && !RESERVED.has(t);
}

/** Exported for tests. */
export function decodeEightfoldSlug(slug: string): EightfoldSlug | null {
  const [tenant, domainRaw, ...rest] = slug.split("|");
  if (rest.length > 0 || !tenant || !validTenant(tenant)) return null;
  const domain = domainRaw ?? `${tenant}.com`;
  if (!DOMAIN_RE.test(domain)) return null;
  return { tenant, domain };
}

function origin(tenant: string): string {
  return `https://${tenant}${HOST_SUFFIX}`;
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
  if (!host.endsWith(HOST_SUFFIX)) return null;
  const tenant = host.slice(0, -HOST_SUFFIX.length);
  if (!validTenant(tenant)) return null;
  const domainParam = url.searchParams.get("domain")?.trim().toLowerCase() || null;
  if (domainParam && !DOMAIN_RE.test(domainParam)) return null;
  const slug = domainParam && domainParam !== `${tenant}.com` ? `${tenant}|${domainParam}` : tenant;
  const pathJob = url.pathname.match(/^\/careers\/job\/(\d+)/);
  const pid = url.searchParams.get("pid");
  const jobId = pathJob ? pathJob[1] : pid && /^\d+$/.test(pid) ? pid : null;
  return { slug, jobId };
}

function boardUrl(slug: string): string {
  const s = decodeEightfoldSlug(slug);
  if (!s) return `https://${slug.split("|")[0]}${HOST_SUFFIX}/careers`;
  return `${origin(s.tenant)}/careers?domain=${encodeURIComponent(s.domain)}`;
}

function postingUrl(s: EightfoldSlug, id: string): string {
  return `${origin(s.tenant)}/careers/job/${id}?domain=${encodeURIComponent(s.domain)}`;
}

type RawPosition = {
  id?: number | string;
  name?: string;
  locations?: unknown;
  location?: string;
  postedTs?: number;
  creationTs?: number;
  department?: string | null;
  workLocationOption?: string | null;
};

type SearchBody = {
  data?: { count?: number; positions?: RawPosition[] } | null;
};

function locationOf(p: RawPosition): string | null {
  const list = Array.isArray(p.locations)
    ? (p.locations as unknown[]).filter((l): l is string => typeof l === "string" && l.trim() !== "")
    : [];
  let place = list.length > 0 ? list.slice(0, 3).join("; ") : (p.location ?? "").trim();
  if (list.length > 3) place = `${place} +${list.length - 3} more`;
  const option = (p.workLocationOption ?? "").toLowerCase();
  if (option === "remote" && !/\bremote\b/i.test(place)) place = place ? `${place} · Remote` : "Remote";
  if (option === "hybrid" && !/\bhybrid\b/i.test(place)) place = place ? `${place} · Hybrid` : "Hybrid";
  return place || null;
}

/** Normalize one pcsx/search page. Exported for tests. */
export function parseEightfoldPositions(body: unknown, slug: string): {
  roles: AtsRole[];
  count: number | null;
  pageSize: number;
} {
  const s = decodeEightfoldSlug(slug);
  const data = (body as SearchBody | null)?.data;
  if (!s || !data || !Array.isArray(data.positions)) {
    throw new AtsFetchError(`eightfold returned an unexpected body for ${slug}`, "eightfold");
  }
  const roles: AtsRole[] = [];
  for (const p of data.positions) {
    const id = p?.id != null ? String(p.id) : "";
    if (!/^\d+$/.test(id) || !p.name?.trim()) continue;
    const ts = typeof p.postedTs === "number" ? p.postedTs : p.creationTs;
    const department = typeof p.department === "string" ? p.department.trim() : "";
    roles.push({
      externalRoleId: id,
      title: p.name.trim(),
      location: locationOf(p),
      departments: department ? [department] : [],
      absoluteUrl: postingUrl(s, id),
      // The list carries no JD; fetchRoleDetail fills it for scored roles.
      jdText: "",
      postedAt: typeof ts === "number" && ts > 0 ? new Date(ts * 1000) : null,
    });
  }
  return {
    roles,
    count: typeof data.count === "number" ? data.count : null,
    pageSize: data.positions.length,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(s: EightfoldSlug, slug: string, start: number): Promise<unknown> {
  const url = `${origin(s.tenant)}/api/pcsx/search?domain=${encodeURIComponent(s.domain)}&start=${start}`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching eightfold ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "eightfold",
    );
  }
  if (res.status === 404 || (res.status >= 300 && res.status < 400)) {
    throw new AtsFetchError(`eightfold board not found: ${slug}`, "eightfold", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(`eightfold responded ${res.status} for ${slug}`, "eightfold", res.status);
  }
  return readVendorJson<unknown>(res, "eightfold");
}

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  const s = decodeEightfoldSlug(slug);
  if (!s) throw new AtsFetchError(`eightfold slug malformed: ${slug}`, "eightfold");
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  let start = 0;
  while (roles.length < MAX_ROLES) {
    if (start > 0) await sleep(PAGE_GAP_MS);
    let page: ReturnType<typeof parseEightfoldPositions>;
    try {
      page = parseEightfoldPositions(await fetchPage(s, slug, start), slug);
    } catch (e) {
      // A later page failing (often a 429) keeps what we already have.
      if (start > 0 && roles.length > 0) break;
      throw e;
    }
    for (const r of page.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      if (roles.length >= MAX_ROLES) break;
    }
    start += page.pageSize || PAGE_SIZE;
    if (page.pageSize === 0) break;
    if (page.count != null && start >= page.count) break;
  }
  return roles;
}

async function fetchRoleDetail(absoluteUrl: string): Promise<{ jdText: string } | null> {
  // Re-parse with our own strict parser so only real Eightfold hosts are
  // ever fetched, then rebuild the detail URL from the parsed parts.
  const parsed = parseUrl(absoluteUrl);
  if (!parsed?.jobId) return null;
  const s = decodeEightfoldSlug(parsed.slug);
  if (!s) return null;
  const url =
    `${origin(s.tenant)}/api/pcsx/position_details?position_id=${parsed.jobId}` +
    `&domain=${encodeURIComponent(s.domain)}&hl=en`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let data: { data?: { jobDescription?: string } | null };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    return null;
  }
  const jdText = stripJdHtml(data.data?.jobDescription ?? "");
  return jdText ? { jdText } : null;
}

export const eightfoldAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["microsoft", "morganstanley"],
  vendor: "eightfold",
  displayName: "Eightfold",
  parseUrl,
  fetchJobs,
  boardUrl,
  fetchRoleDetail,
};
