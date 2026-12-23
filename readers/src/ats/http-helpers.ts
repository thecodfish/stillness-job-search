// Shared plumbing for the job board readers added from AZI-298 on. Each
// reader still owns its vendor's hosts, URL shapes and payloads; this file
// only holds the parts every one of them repeats: a fetch that refuses
// redirects and maps failures to AtsFetchError, and small coercion helpers.
//
// Status discipline: a reader built here does NOT pass a 404 through as a
// "dead slug" status unless it opts in with `deadOn404`. A dead status makes
// the hourly refresh clear the company's saved board link (refresh.ts
// demoteBoard), and most of these readers were written from documented
// endpoints rather than checked live from this environment. A wrong endpoint
// must show up as a failing reader in the nightly check, never as every
// company on that vendor quietly losing its link.

import { stripJdHtml } from "./greenhouse";
import { AtsFetchError, isDeadSlugStatus, readVendorJson } from "./types";

export const DEFAULT_FETCH_TIMEOUT_MS = 15000;

export type VendorFetchInit = Omit<RequestInit, "redirect" | "signal"> & {
  /** Short description for error messages, e.g. "acme page 2". */
  label: string;
  timeoutMs?: number;
  /**
   * Pass 404/410 through as the error status, which the refresh treats as a
   * dead board and clears the saved link. Only for an endpoint whose 404 is
   * known to mean "no such tenant".
   */
  deadOn404?: boolean;
  /**
   * Hand a 3xx back to the caller instead of throwing, so it can read the
   * Location header without following it (Jobvite reports an empty board as
   * a redirect). The redirect is still never followed.
   */
  returnRedirects?: boolean;
};

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * GET/POST one vendor URL. https only; redirects are refused (a reader only
 * ever talks to the vendor's own hosts, and a redirect usually means a moved
 * or unknown tenant). Throws AtsFetchError on transport errors and non-2xx.
 */
export async function vendorFetch(
  vendor: string,
  url: string,
  init: VendorFetchInit,
): Promise<Response> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AtsFetchError(`${vendor}: malformed request URL for ${init.label}`, vendor);
  }
  if (parsed.protocol !== "https:") {
    throw new AtsFetchError(`${vendor}: refusing a non-https request for ${init.label}`, vendor);
  }
  const {
    label,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    deadOn404 = false,
    returnRedirects = false,
    ...rest
  } = init;
  let res: Response;
  try {
    res = await fetch(parsed.href, {
      ...rest,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new AtsFetchError(`network error fetching ${vendor} ${label}: ${message(e)}`, vendor);
  }
  if (res.status >= 300 && res.status < 400) {
    if (returnRedirects) return res;
    throw new AtsFetchError(`${vendor} redirected ${label} (${res.status})`, vendor);
  }
  if (!res.ok) {
    // Without the opt-in, no status the refresh reads as "dead board"
    // (400/404/410/422) is passed through.
    const status = isDeadSlugStatus(res.status)
      ? deadOn404 && (res.status === 404 || res.status === 410)
        ? res.status
        : undefined
      : res.status;
    throw new AtsFetchError(`${vendor} responded ${res.status} for ${label}`, vendor, status);
  }
  return res;
}

export async function vendorJson<T>(
  vendor: string,
  url: string,
  init: VendorFetchInit,
): Promise<T> {
  const res = await vendorFetch(vendor, url, {
    ...init,
    headers: { accept: "application/json", ...(init.headers as Record<string, string> | undefined) },
  });
  return readVendorJson<T>(res, vendor);
}

export async function vendorText(
  vendor: string,
  url: string,
  init: VendorFetchInit,
): Promise<string> {
  const res = await vendorFetch(vendor, url, init);
  try {
    return await res.text();
  } catch (e) {
    throw new AtsFetchError(`${vendor}: could not read ${init.label}: ${message(e)}`, vendor);
  }
}

/** A 3xx response (fetched with redirect: "manual"). */
export function isRedirect(res: Response): boolean {
  return res.status >= 300 && res.status < 400;
}

/**
 * Whether a redirect's Location points at one of `hosts` (a vendor's own
 * marketing site, which is where some vendors send an unknown tenant).
 * A missing or unreadable Location is not a match.
 */
export function redirectsTo(res: Response, hosts: ReadonlySet<string>): boolean {
  const loc = res.headers.get("location");
  if (!loc) return false;
  try {
    const u = new URL(loc, res.url || "https://invalid.example/");
    return u.protocol === "https:" && hosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Trimmed, whitespace-collapsed string, or "" for anything else. */
export function str(v: unknown): string {
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

/** A string or number id as a string, or "". */
export function idOf(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  return "";
}

/**
 * An absolute https URL with no credentials, optionally restricted to hosts
 * `hostOk` accepts; otherwise null. Used for links we store, never fetch.
 */
export function httpsUrl(v: unknown, hostOk?: (host: string) => boolean): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== "https:" || u.username || u.password) return null;
    if (hostOk && !hostOk(u.hostname.toLowerCase())) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** ISO/RFC date strings, epoch seconds or epoch milliseconds; else null. */
export function dateOf(v: unknown): Date | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return new Date(v < 1e12 ? v * 1000 : v);
  }
  if (typeof v === "string" && v.trim()) {
    const t = v.trim();
    if (/^\d{10,13}$/.test(t)) return dateOf(Number(t));
    // US "M/D/YYYY" (Cornerstone, ADP, UKG).
    const us = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (us) {
      const d = new Date(Date.UTC(Number(us[3]), Number(us[1]) - 1, Number(us[2])));
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : new Date(ms);
  }
  return null;
}

/** Join non-empty place parts with ", " and drop repeats. */
export function place(...parts: unknown[]): string {
  const out: string[] = [];
  for (const p of parts) {
    const s = str(p);
    if (s && !out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.join(", ");
}

/** Join distinct locations with " · "; null when none. */
export function joinLocations(locs: string[]): string | null {
  const out: string[] = [];
  for (const l of locs) {
    const s = str(l);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.length ? out.join(" · ") : null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  semi: ";", comma: ",", lpar: "(", rpar: ")", colon: ":", period: ".",
  excl: "!", quest: "?", sol: "/", bsol: "\\", num: "#", percnt: "%",
  dollar: "$", plus: "+", equals: "=", lowbar: "_", hyphen: "-", dash: "-",
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  hellip: "…", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™",
  euro: "€", pound: "£", yen: "¥", deg: "°", times: "×", laquo: "«", raquo: "»",
  lsqb: "[", rsqb: "]", lcub: "{", rcub: "}", ast: "*", commat: "@", Tab: "\t",
  NewLine: "\n", vert: "|", grave: "`", Hat: "^", tilde: "~",
  eacute: "é", egrave: "è", aacute: "á", agrave: "à", oacute: "ó", uacute: "ú",
  iacute: "í", ntilde: "ñ", ccedil: "ç", uuml: "ü", ouml: "ö", auml: "ä", szlig: "ß",
};

/** Decode named and numeric character references once. */
export function decodeEntities(s: string): string {
  if (!s || !s.includes("&")) return s ?? "";
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return whole;
      }
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[ref] ?? NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** HTML (possibly entity-escaped) to readable plain text. */
export function htmlText(html: unknown): string {
  if (typeof html !== "string" || !html) return "";
  return stripJdHtml(decodeEntities(html));
}

/** One-line plain text from a fragment of markup (titles, cells). */
export function inlineText(html: unknown): string {
  return str(htmlText(html).replace(/\n+/g, " "));
}

function findJobPosting(node: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 6 || !node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findJobPosting(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const o = node as Record<string, unknown>;
  const type = o["@type"];
  if (type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"))) return o;
  return o["@graph"] ? findJobPosting(o["@graph"], depth + 1) : null;
}

/**
 * The description of the first schema.org JobPosting in a page's JSON-LD
 * blocks, as plain text; "" when there is none. Some vendors percent-encode
 * the description, so that is undone first.
 */
export function jsonLdJobDescription(html: string): string {
  if (typeof html !== "string") return "";
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi;
  for (const m of html.matchAll(re)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const posting = findJobPosting(parsed);
    let d = typeof posting?.description === "string" ? posting.description : "";
    if (/%[0-9a-f]{2}/i.test(d) && !/<[a-z]/i.test(d)) {
      try {
        d = decodeURIComponent(d);
      } catch {
        // keep as is
      }
    }
    const text = htmlText(d);
    if (text) return text;
  }
  return "";
}
