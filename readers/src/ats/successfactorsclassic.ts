// SAP SuccessFactors classic career sites (AZI-298): the plain board SAP
// hosts itself at
//
//   https://career<N>.successfactors.(com|eu)/career?company=<ID>
//
// with no branded domain in front. The slug is "<host>/<company>". There is
// no JSON API; the page's own script talks to the server over DWR remoting,
// and this reader replays what that page does for any anonymous visitor:
//
//   1. GET /career?company=<ID>&navBarLevel=JOB_SEARCH
//      Session cookies, the CSRF key the page embeds (ajaxSecKey="..."), the
//      AjaxService view id and the page language.
//   2. POST /xi/ajax/remoting/call/plaincall/careerJobSearchControllerProxy.<method>.dwr
//      (text/plain DWR body, cookie + CSRF headers), in order:
//        getInitialJobSearchData   the filter fields and keyword languages
//        updateUserSelectedValues  the search criteria (every language, no
//                                  filter), kept in the server session
//        search                    the postings, 50 per call
//
// DWR replies are JavaScript ("var s0={};s0.title="x";..."). They are read
// with a small tokenizer, never evaluated. The list carries id, title and
// posting date (M/D/YYYY or D/M/YYYY by locale), nothing about place and no
// JD, so these roles are not scored. A page past the end answers with the
// board's rows again, so a repeated page ends the walk.
//
// Flow, protocol and the date-order rule learned from career-ops
// (providers/successfactors-classic.mjs, MIT, (c) 2026 Santiago Fernández de
// Valderrama); see THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only career<N>.successfactors.(com|eu) is fetched, redirects refused.
// A login page, challenge or 403 is an error, never worked around.

import {
  decodeEntities,
  inlineText,
  sleep,
  vendorFetch,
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

const VENDOR = "successfactorsclassic";
const HOST_RE = /^career\d{0,3}\.successfactors\.(?:com|eu)$/;
const COMPANY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOCALE_RE = /^[a-z]{2}_[A-Z]{2}$/;
const CONTROLLER = "careerJobSearchControllerProxy";
const FALLBACK_VIEW_ID = "/ui/rcmcareer/pages/careersite/career.jsp.xhtml";
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
const PAGE_DELAY_MS = 250;

function splitSlug(slug: string): { host: string; company: string } | null {
  const [host, company, ...rest] = slug.split("/");
  if (rest.length || !host || !company) return null;
  if (!HOST_RE.test(host) || !COMPANY_RE.test(company)) return null;
  return { host, company };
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
  if (!HOST_RE.test(host)) return null;
  if (url.pathname.replace(/\/+$/, "").toLowerCase() !== "/career") return null;
  const company = url.searchParams.get("company") ?? "";
  if (!COMPANY_RE.test(company)) return null;
  const job = url.searchParams.get("career_job_req_id");
  return {
    slug: `${host}/${company}`,
    jobId: job && /^\d{1,20}$/.test(job) ? job : null,
  };
}

function boardUrl(slug: string): string {
  const p = splitSlug(slug);
  return p
    ? `https://${p.host}/career?company=${encodeURIComponent(p.company)}`
    : "";
}

/** Encode DWR call parameters as the page's own DWR engine does. Exported for tests. */
export function dwrParams(params: unknown[]): string[] {
  const lines: string[] = [];
  let n = 0;
  const enc = (v: unknown): string => {
    if (v === null || v === undefined) return "null:null";
    if (typeof v === "string") return `string:${encodeURIComponent(v)}`;
    if (typeof v === "number") return `number:${v}`;
    if (typeof v === "boolean") return `boolean:${v}`;
    const ref = (x: unknown) => {
      const id = `c0-e${++n}`;
      lines.push(`${id}=${enc(x)}`);
      return `reference:${id}`;
    };
    if (Array.isArray(v)) return `Array:[${v.map(ref).join(",")}]`;
    return `Object_Object:{${Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${k}:${ref(x)}`)
      .join(", ")}}`;
  };
  const top = params.map((p, i) => `c0-param${i}=${enc(p)}`);
  return [...lines, ...top];
}

function unescapeJs(s: string): string {
  const simple: Record<string, string> = {
    n: "\n",
    r: "\r",
    t: "\t",
    b: "\b",
    f: "\f",
    v: "\v",
    "0": "\0",
  };
  return s.replace(
    /\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g,
    (_m, e: string) =>
      e.length > 1
        ? String.fromCharCode(parseInt(e.slice(1), 16))
        : (simple[e] ?? e),
  );
}

type DwrValue = Record<string, unknown> | unknown[];

/** Read a DWR reply into its objects, without evaluating it. Exported for tests. */
export function parseDwr(text: string): DwrValue[] {
  if (typeof text !== "string")
    throw new AtsFetchError("successfactors: DWR reply is not text", VENDOR);
  if (/^dwr\.engine\._remoteHandleException\(/m.test(text)) {
    const message = /"message":"([^"]{0,200})"/.exec(text)?.[1] ?? "unknown";
    throw new AtsFetchError(`successfactors: DWR error: ${message}`, VENDOR);
  }
  if (!/^dwr\.engine\._remoteHandleCallback\(/m.test(text)) {
    throw new AtsFetchError(
      "successfactors: reply is not a DWR reply (session or CSRF key rejected, or a login page)",
      VENDOR,
    );
  }
  // Blank out string contents so statements inside literals can't match; the
  // lengths stay equal, so offsets into `code` are offsets into `text`.
  const code = text.replace(
    /"(?:[^"\\]|\\.)*"/g,
    (lit) => `"${" ".repeat(lit.length - 2)}"`,
  );
  const vars = new Map<string, DwrValue>();
  for (const m of code.matchAll(/var (s\d+)=(\{\}|\[\]);/g))
    vars.set(m[1], m[2] === "{}" ? {} : []);
  const val = (tok: string): unknown => {
    if (tok[0] === '"') return unescapeJs(tok.slice(1, -1));
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (tok === "null") return null;
    return /^s\d+$/.test(tok) ? vars.get(tok) : Number(tok);
  };
  const ASSIGN =
    /(s\d+)(?:\.(\w+)|\['([^']*)'\]|\[(\d+)\])=("(?:[^"\\]|\\.)*"|-?[\d.]+|true|false|null|s\d+);/g;
  for (const m of code.matchAll(ASSIGN)) {
    const target = vars.get(m[1]) as Record<string, unknown> | undefined;
    if (!target) continue;
    const end = m.index! + m[0].length - 1;
    const start = end - m[5].length;
    const key = m[2] ?? m[3] ?? m[4];
    if (key === "__proto__" || key === "constructor" || key === "prototype")
      continue;
    target[key] = val(text.slice(start, end));
  }
  return [...vars.values()];
}

/** A parser for the list's slash dates, day-first unless the data or language say otherwise. */
function dateParser(dates: string[], lang: string): (d: string) => Date | null {
  let dayFirst = !/^en/i.test(lang);
  for (const d of dates) {
    const [a, b] = d.split("/").map(Number);
    if (a > 12) {
      dayFirst = true;
      break;
    }
    if (b > 12) {
      dayFirst = false;
      break;
    }
  }
  return (d) => {
    const [a, b, y] = d.split("/").map(Number);
    const [day, month] = dayFirst ? [a, b] : [b, a];
    if (!y || !(month >= 1 && month <= 12) || !(day >= 1 && day <= 31))
      return null;
    const dt = new Date(Date.UTC(y, month - 1, day));
    return dt.getUTCDate() === day ? dt : null;
  };
}

type Posting = {
  id?: unknown;
  title?: unknown;
  postingDate?: unknown;
  defaultLocale?: unknown;
};

/** Map one search reply to roles. Exported for tests. */
export function parseSfSearch(
  objects: DwrValue[],
  host: string,
  lang: string,
): { roles: AtsRole[]; keys: string[]; total: number | null } {
  const results = objects.find(
    (o) =>
      !Array.isArray(o) &&
      Array.isArray((o as Record<string, unknown>).postings),
  ) as
    | { postings: unknown[]; postingCount?: unknown; detailURLPrefix?: unknown }
    | undefined;
  if (!results)
    throw new AtsFetchError(
      "successfactors: no postings list in the search reply",
      VENDOR,
    );
  const prefix =
    typeof results.detailURLPrefix === "string" ? results.detailURLPrefix : "";
  const rows = results.postings.filter(
    (p): p is Posting => !!p && typeof p === "object",
  );
  if (rows.length && !/^\/career\?/.test(prefix)) {
    throw new AtsFetchError(
      "successfactors: postings but no usable detail link prefix",
      VENDOR,
    );
  }
  const toDate = dateParser(
    rows
      .map((p) => (typeof p.postingDate === "string" ? p.postingDate : ""))
      .filter(Boolean),
    lang,
  );
  const roles: AtsRole[] = [];
  const keys: string[] = [];
  for (const p of rows) {
    const id =
      typeof p.id === "number"
        ? String(p.id)
        : typeof p.id === "string"
          ? p.id.trim()
          : "";
    const title =
      typeof p.title === "string" ? inlineText(decodeEntities(p.title)) : "";
    keys.push(`${id}|${title}`);
    if (!/^\d{1,20}$/.test(id) || !title) continue;
    const locale =
      typeof p.defaultLocale === "string" && LOCALE_RE.test(p.defaultLocale)
        ? p.defaultLocale
        : null;
    const path = prefix
      .replace(/%5f/gi, "_")
      .replace(/(rcm_site_locale=)[A-Za-z_]+/, (m, k: string) =>
        locale ? k + locale : m,
      );
    roles.push({
      externalRoleId: id,
      title,
      location: null,
      departments: [],
      absoluteUrl: `https://${host}${path}${id}`,
      jdText: "",
      postedAt:
        typeof p.postingDate === "string" ? toDate(p.postingDate) : null,
    });
  }
  const total = Number.isInteger(results.postingCount)
    ? (results.postingCount as number)
    : null;
  return { roles, keys, total };
}

function cookieHeader(res: Response): string {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  const list = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
  return list
    .map((c) => c.split(";")[0].trim())
    .filter((c) => /^[^=\s]+=/.test(c))
    .join("; ");
}

function scriptSessionId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return hex + String(bytes[0] % 1000);
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const p = splitSlug(slug);
  if (!p)
    throw new AtsFetchError(`successfactors slug malformed: ${slug}`, VENDOR);
  const origin = `https://${p.host}`;
  const searchPage = `/career?company=${encodeURIComponent(p.company)}&navBarLevel=JOB_SEARCH`;
  const boot = await vendorFetch(VENDOR, `${origin}${searchPage}`, {
    label: `${slug} search page`,
    headers: { accept: "text/html" },
  });
  let html: string;
  try {
    html = await boot.text();
  } catch (e) {
    throw new AtsFetchError(
      `successfactors: could not read the ${slug} search page: ${e instanceof Error ? e.message : e}`,
      VENDOR,
    );
  }
  const key = /ajaxSecKey="([^"]{1,200})"/.exec(html)?.[1];
  if (!key)
    throw new AtsFetchError(
      `successfactors: no session key on the ${slug} search page (login page or changed markup)`,
      VENDOR,
    );
  const viewId =
    /AjaxService\.setViewId\('([^']{1,200})'\)/.exec(html)?.[1] ??
    FALLBACK_VIEW_ID;
  const lang = /<html[^>]*\blang="([^"]{1,20})"/i.exec(html)?.[1] ?? "en";
  const cookie = cookieHeader(boot);

  let batch = 0;
  const dwr = async (method: string, page: string, params: unknown[]) => {
    const body = [
      "callCount=1",
      `page=${page}`,
      "httpSessionId=",
      `scriptSessionId=${scriptSessionId()}`,
      `c0-scriptName=${CONTROLLER}`,
      `c0-methodName=${method}`,
      "c0-id=0",
      ...dwrParams(params),
      `batchId=${batch++}`,
      "",
    ].join("\n");
    const text = await vendorText(
      VENDOR,
      `${origin}/xi/ajax/remoting/call/plaincall/${CONTROLLER}.${method}.dwr`,
      {
        label: `${slug} ${method}`,
        method: "POST",
        headers: {
          "content-type": "text/plain",
          accept: "*/*",
          origin,
          referer: `${origin}${searchPage}`,
          "x-csrf-token": key,
          "x-ajax-token": key,
          viewid: viewId,
          "x-subaction": "0",
          "x-sap-page-info": `companyId=${p.company}`,
          ...(cookie ? { cookie } : {}),
        },
        body,
      },
    );
    return parseDwr(text);
  };

  const init = await dwr("getInitialJobSearchData", searchPage, [
    {
      filterOnly: "Y",
      jobAlertId: "",
      returnToList: "",
      browserTimeZone: "UTC",
    },
  ]);
  const objs = init.filter(
    (o): o is Record<string, unknown> => !Array.isArray(o),
  );
  const filters = objs.filter(
    (o) => typeof o.fieldName === "string" && "fieldType" in o,
  );
  const languages = objs
    .map((o) => o.value)
    .filter((v): v is string => typeof v === "string" && LOCALE_RE.test(v));
  if (!filters.length || !languages.length) {
    throw new AtsFetchError(
      "successfactors: no filter fields or languages in the initial data",
      VENDOR,
    );
  }
  const searchScope =
    (objs.find((o) => typeof o.searchScope === "string")?.searchScope as
      | string
      | undefined) ?? "1";
  await dwr("updateUserSelectedValues", searchPage, [
    {
      daysPostedWithin: null,
      exactMatch: false,
      fullySelectedPicklists: {},
      jobReqId: null,
      keyword: "",
      keywordLanguageSelectedValues: languages,
      objSelectedValues: {},
      picklistSelectedValues: Object.fromEntries(
        filters
          .filter((f) => f.fieldType === "picklist")
          .map((f) => [f.fieldName as string, []]),
      ),
      radialField: null,
      searchScope,
    },
    null,
  ]);

  const summaryPage = `/career?company=${encodeURIComponent(p.company)}&career%5fns=job%5flisting%5fsummary&navBarLevel=JOB%5fSEARCH&_s.crb=${encodeURIComponent(key)}`;
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  const seenKeys = new Set<string>();
  let total: number | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    if (page > 1) await sleep(PAGE_DELAY_MS);
    let reply: DwrValue[];
    try {
      reply = await dwr("search", summaryPage, [
        {
          pagination: {
            currentPage: page,
            endRow: page * PAGE_SIZE,
            increaseCandSummaryPagination: false,
            pageSize: String(PAGE_SIZE),
            startRow: (page - 1) * PAGE_SIZE + 1,
            totalCount: total ?? 0,
          },
          sortByColumn: "JOB_POSTING_DATE",
          sortOrder: "DESC",
        },
      ]);
    } catch (e) {
      // The first page fails loud; a later one keeps what was read, marked partial.
      if (page === 1) throw e;
      return markTruncated(roles);
    }
    let parsed: ReturnType<typeof parseSfSearch>;
    try {
      parsed = parseSfSearch(reply, p.host, lang);
    } catch (e) {
      if (page === 1) throw e;
      return markTruncated(roles);
    }
    total = parsed.total ?? total;
    if (
      page > 1 &&
      parsed.keys.length > 0 &&
      parsed.keys.every((k) => seenKeys.has(k))
    ) {
      return total !== null && seenKeys.size >= total
        ? roles
        : markTruncated(roles);
    }
    for (const k of parsed.keys) seenKeys.add(k);
    for (const r of parsed.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
    }
    if (parsed.keys.length < PAGE_SIZE) break;
    if (page === MAX_PAGES && !(total !== null && seenKeys.size >= total))
      return markTruncated(roles);
  }
  if (total !== null && total > 0 && roles.length === 0) {
    throw new AtsFetchError(
      "successfactors: postings counted but none read",
      VENDOR,
    );
  }
  return roles;
}

export const successfactorsclassicAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: [
    "career4.successfactors.com/ARAMARKPROD",
    "career8.successfactors.com/brevardcou",
  ],
  vendor: VENDOR,
  displayName: "SuccessFactors",
  parseUrl,
  fetchJobs,
  boardUrl,
};
