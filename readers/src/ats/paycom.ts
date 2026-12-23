// Paycom (AZI-298). A Paycom job board lives at
//
//   https://www.paycomonline.net/v4/ats/web.php/portal/<clientKey>/career-page
//
// (some tenants sit on a regional host such as phx.us-west.paycomonline.net).
// It is read in two public, no-login steps:
//
//   1. GET the career page. Its HTML carries a short-lived anonymous token
//      (a JWT minted for every visitor) and the tenant's
//      `atsPortalMantleServiceUrl`.
//   2. POST <serviceUrl>api/ats/job-posting-previews/search
//      headers authorization: <token>
//      body { skip, take, filtersForQuery: { ...empty filters } }
//      -> { jobPostingPreviews: [ { jobId, jobTitle, locations, description,
//             postedOn } ], jobPostingPreviewsCount }
//
// The preview's `description` is a teaser, so no JD is stored, and `postedOn`
// is usually empty. Postings live at .../portal/<clientKey>/jobs/<jobId>.
// The slug is the client key, or "<regional host prefix>/<clientKey>".
//
// Endpoints and payloads learned from career-ops (providers/paycom.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md. This
// is a fresh implementation.
//
// SSRF: the career page is fetched only on *.paycomonline.net, and the service
// URL it names is used only when it is https on *.paycomonline.net too.

import { dateOf, idOf, str, vendorJson, vendorText } from "./http-helpers";
import { type AtsAdapter, type AtsRole, type AtsRoleList, type AtsUrlParts, AtsFetchError, markTruncated } from "./types";

const VENDOR = "paycom";
const ROOT = "paycomonline.net";
const KEY_RE = /^[0-9A-Fa-f]{16,64}$/;
const PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?){0,2}$/;
const JOB_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TAKE = 300;

type Tenant = { host: string; key: string };

function decodeSlug(slug: string): Tenant | null {
  const parts = slug.split("/");
  if (parts.length === 1) return KEY_RE.test(parts[0]) ? { host: `www.${ROOT}`, key: parts[0] } : null;
  if (parts.length !== 2 || !PREFIX_RE.test(parts[0]) || parts[0] === "www" || !KEY_RE.test(parts[1])) return null;
  return { host: `${parts[0]}.${ROOT}`, key: parts[1] };
}

function encodeSlug(host: string, key: string): string {
  return host === `www.${ROOT}` ? key : `${host.slice(0, -(ROOT.length + 1))}/${key}`;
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
  if (!host.endsWith(`.${ROOT}`)) return null;
  const m = url.pathname.match(/\/portal\/([^/]+)(?:\/jobs\/([^/?#]+))?/);
  if (!m) return null;
  const slug = encodeSlug(host, m[1]);
  if (!decodeSlug(slug)) return null;
  return { slug, jobId: m[2] && JOB_RE.test(m[2]) ? m[2] : null };
}

function careerPage(t: Tenant): string {
  return `https://${t.host}/v4/ats/web.php/portal/${t.key}/career-page`;
}

function boardUrl(slug: string): string {
  const t = decodeSlug(slug);
  return t ? careerPage(t) : `https://www.${ROOT}/`;
}

/** Token and service URL from the career page. Exported for tests. */
export function extractPaycomSession(html: string): { token: string; serviceUrl: string } | null {
  if (typeof html !== "string" || !html) return null;
  const token = (html.match(/eyJ0eXAiOiJKV1Qi[A-Za-z0-9_.-]+/) ?? [])[0];
  const flat = html.replace(/\\/g, "");
  const svc = (flat.match(/atsPortalMantleServiceUrl"?\s*:?\s*"?(https:\/\/[a-z0-9.-]+\.paycomonline\.net\/?)/i) ??
    [])[1];
  if (!token || !svc) return null;
  return { token, serviceUrl: svc.endsWith("/") ? svc : `${svc}/` };
}

/** Parse the previews search response. Exported for tests. */
export function parsePaycomPreviews(t: Tenant, json: unknown): { roles: AtsRole[]; total: number | null } {
  const page = (json && typeof json === "object" ? json : {}) as {
    jobPostingPreviews?: unknown;
    jobPostingPreviewsCount?: unknown;
  };
  if (!Array.isArray(page.jobPostingPreviews)) {
    throw new AtsFetchError("paycom: response has no jobPostingPreviews array", VENDOR);
  }
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const p of page.jobPostingPreviews as Record<string, unknown>[]) {
    if (!p || typeof p !== "object") continue;
    const title = str(p.jobTitle);
    const id = idOf(p.jobId);
    if (!title || !id || !JOB_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    roles.push({
      externalRoleId: id,
      title,
      location: str(p.locations) || null,
      departments: [],
      absoluteUrl: `https://${t.host}/v4/ats/web.php/portal/${t.key}/jobs/${id}`,
      jdText: "",
      postedAt: dateOf(p.postedOn),
    });
  }
  const total = typeof page.jobPostingPreviewsCount === "number" ? page.jobPostingPreviewsCount : null;
  return { roles, total };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const t = decodeSlug(slug);
  if (!t) throw new AtsFetchError(`paycom slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(VENDOR, careerPage(t), { label: `${t.key} career page`, headers: { accept: "text/html" } });
  const session = extractPaycomSession(html);
  if (!session) throw new AtsFetchError(`paycom: no token or service URL on the ${t.key} career page`, VENDOR);
  let svcHost: string;
  try {
    svcHost = new URL(session.serviceUrl).hostname;
  } catch {
    throw new AtsFetchError("paycom: malformed service URL", VENDOR);
  }
  if (!svcHost.endsWith(`.${ROOT}`)) throw new AtsFetchError(`paycom: untrusted service host ${svcHost}`, VENDOR);
  const json = await vendorJson<unknown>(VENDOR, `${session.serviceUrl}api/ats/job-posting-previews/search`, {
    label: `${t.key} search`,
    method: "POST",
    headers: { authorization: session.token, "content-type": "application/json" },
    body: JSON.stringify({
      skip: 0,
      take: TAKE,
      filtersForQuery: {
        distanceFrom: 0,
        workEnvironments: [],
        positionTypes: [],
        educationLevels: [],
        categories: [],
        travelTypes: [],
        shiftTypes: [],
        otherFilters: [],
        keywordSearchText: "",
        location: "",
        sortOption: "",
      },
    }),
  });
  const { roles, total } = parsePaycomPreviews(t, json);
  return total !== null && total > roles.length ? markTruncated(roles) : roles;
}

export const paycomAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["67DF45E5041B62E94A0B0059AB78D154", "2FD820BD80EC5D7EE4BCD8B153EE41EB"],
  vendor: VENDOR,
  displayName: "Paycom",
  parseUrl,
  fetchJobs,
  boardUrl,
};
