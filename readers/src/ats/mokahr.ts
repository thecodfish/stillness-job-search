// MokaHR (AZI-301). A Chinese ATS used by many AI and tech employers. A
// tenant's careers site lives on the shared host, under an org id and a
// numeric site id:
//
//   https://app.mokahr.com/social-recruitment/<orgId>/<siteId>
//   https://app.mokahr.com/campus-recruitment/<orgId>/<siteId>
//   https://app.mokahr.com/apply/<orgId>/<siteId>
//
// The site reads one public endpoint, 50 rows a page:
//
//   POST /api/outer/ats-apply/website/jobs/v2
//        { siteId, orgId, locale: "zh-CN", limit: 50, offset }
//   { data: "<base64>", necromancer: "<16 characters>" }
//
// The answer is wrapped the way the site's own page code expects: AES-128-
// CBC, the key is the `necromancer` string sent in the same answer, and the
// IV is a constant from the page code. Unwrapped it reads
// { success, code, data: { jobs: [{ id, title, locations, department,
// commitment, jobDescription, createdAt }] } }. Every visitor's browser
// does the same unwrapping; nothing here is behind a sign-in. Two boards
// the site's robots.txt excludes are refused.
//
// Decryption uses Web Crypto rather than node:crypto because the registry
// is also bundled into client components.
//
// The slug is "<kind>/<orgId>/<siteId>". Postings link into the site's own
// page as "#/job/<id>".
//
// Endpoint and envelope learned from career-ops (providers/mokahr.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only app.mokahr.com is fetched, redirects refused. Posting links
// are built from the slug and the row id.

import { htmlText, idOf, inlineText, joinLocations, sleep, vendorJson } from "./http-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "mokahr";
const HOST = "app.mokahr.com";
const SLUG_RE = /^(social-recruitment|campus-recruitment|apply)\/([A-Za-z0-9_-]{1,64})\/([1-9][0-9]{0,9})$/;
// Excluded by app.mokahr.com/robots.txt (as career-ops records it).
const ROBOTS_EXCLUDED = new Set(["lingjuninvest/46355", "shopee/74378"]);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const PAGE_DELAY_MS = 400;
const IV = "de7c21ed8d6f50fe";

type Kind = "social-recruitment" | "campus-recruitment" | "apply";
type Board = { kind: Kind; orgId: string; siteId: number };

/** The slug's parts, or null. Exported for tests. */
export function mokahrBoard(slug: string): Board | null {
  const m = SLUG_RE.exec(slug);
  if (!m || ROBOTS_EXCLUDED.has(`${m[2].toLowerCase()}/${m[3]}`)) return null;
  return { kind: m[1] as Kind, orgId: m[2], siteId: Number(m[3]) };
}

const siteUrl = (b: Board) => `https://${HOST}/${b.kind}/${b.orgId}/${b.siteId}`;

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST) return null;
  const m = url.pathname.match(
    /^\/(social-recruitment|campus-recruitment|apply)\/([A-Za-z0-9_-]{1,64})\/([1-9][0-9]{0,9})\/?$/,
  );
  if (!m) return null;
  const slug = `${m[1]}/${m[2]}/${m[3]}`;
  if (!mokahrBoard(slug)) return null;
  const job = url.hash.match(/^#\/job\/([^/?#]{1,200})/);
  let jobId: string | null = null;
  if (job) {
    try {
      const id = decodeURIComponent(job[1]);
      jobId = ID_RE.test(id) ? id : null;
    } catch {
      jobId = null;
    }
  }
  return { slug, jobId };
}

function boardUrl(slug: string): string {
  const b = mokahrBoard(slug);
  return b ? siteUrl(b) : "";
}

function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Unwrap one answer's `data` with its `necromancer` key. Exported for tests. */
export async function mokahrUnwrap(data: unknown, key: unknown): Promise<unknown> {
  if (typeof data !== "string" || typeof key !== "string") {
    throw new AtsFetchError("mokahr: answer has no wrapped data", VENDOR);
  }
  const keyBytes = new TextEncoder().encode(key);
  if (keyBytes.length !== 16) {
    throw new AtsFetchError("mokahr: answer key is not 16 bytes", VENDOR);
  }
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, [
      "decrypt",
    ]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: new TextEncoder().encode(IV) },
      cryptoKey,
      fromBase64(data),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new AtsFetchError("mokahr: could not unwrap the answer", VENDOR);
  }
}

type Row = {
  id?: unknown;
  title?: unknown;
  locations?: unknown;
  department?: unknown;
  jobDescription?: unknown;
  createdAt?: unknown;
};

/** Map one row to a role. Exported for tests. */
export function mokahrRole(row: Row, b: Board): AtsRole | null {
  const id = idOf(row?.id);
  const title = inlineText(row?.title);
  if (!ID_RE.test(id) || !title) return null;
  const places = (Array.isArray(row.locations) ? row.locations : []).map((l) =>
    l && typeof l === "object"
      ? [inlineText((l as Record<string, unknown>).provinceName), inlineText((l as Record<string, unknown>).cityName)]
          .filter((p, i, all) => p && all.indexOf(p) === i)
          .join(" ")
      : "",
  );
  const dept =
    row.department && typeof row.department === "object"
      ? inlineText((row.department as Record<string, unknown>).name)
      : "";
  // Only a timestamp with its zone; a bare local time would shift.
  const created =
    typeof row.createdAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(row.createdAt.trim())
      ? new Date(row.createdAt.trim())
      : null;
  return {
    externalRoleId: id,
    title,
    location: joinLocations(places),
    departments: dept ? [dept] : [],
    absoluteUrl: `${siteUrl(b)}#/job/${encodeURIComponent(id)}`,
    jdText: htmlText(row.jobDescription),
    postedAt: created && !Number.isNaN(created.getTime()) ? created : null,
  };
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const b = mokahrBoard(slug);
  if (!b) throw new AtsFetchError(`mokahr slug malformed or excluded: ${slug}`, VENDOR);
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0) await sleep(PAGE_DELAY_MS);
    const wrapped = await vendorJson<{ data?: unknown; necromancer?: unknown }>(
      VENDOR,
      `https://${HOST}/api/outer/ats-apply/website/jobs/v2`,
      {
        label: `${slug} page ${page + 1}`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          siteId: b.siteId,
          orgId: b.orgId,
          locale: "zh-CN",
          limit: PAGE_SIZE,
          offset: page * PAGE_SIZE,
        }),
      },
    );
    const plain = (await mokahrUnwrap(wrapped?.data, wrapped?.necromancer)) as {
      success?: unknown;
      data?: { jobs?: unknown };
    } | null;
    const jobs = plain?.data?.jobs;
    if (plain?.success !== true || !Array.isArray(jobs)) {
      throw new AtsFetchError(`mokahr: ${slug} page ${page + 1} is not a job list`, VENDOR);
    }
    for (const row of jobs as Row[]) {
      const role = row && typeof row === "object" ? mokahrRole(row, b) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
    if (jobs.length < PAGE_SIZE) return roles;
  }
  return markTruncated(roles);
}

export const mokahrAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["social-recruitment/high-flyer/140576", "apply/moonshot/148506"],
  vendor: VENDOR,
  displayName: "MokaHR",
  parseUrl,
  fetchJobs,
  boardUrl,
};
