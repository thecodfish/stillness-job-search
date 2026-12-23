// Factorial (AZI-299). Factorial's ATS hosts a careers board per customer on
// one of its domains: <tenant>.factorialhr.com, <tenant>.factorial.com,
// <tenant>.factorialhr.pt and others. The board's home page server-renders
// every posting, grouped by office:
//
//   <div data-target='job-filters.officeGroup'>
//     <h3>Barcelona</h3>
//     <li class='job-offer-item' data-is-remote='false'
//         data-job-postings-url='https://<tenant>.factorial.com/job_posting/<slug>-<id>'>
//       <div class="… factorial__headingFontFamily">Account Executive</div>
//
// The slug is the board's host, "<tenant>.<domain>". `.factorialhr.com`
// redirects, so it is read (and stored) as `.factorial.com`. A board links
// its postings to the tenant's home domain, so a posting on the same tenant
// label under any Factorial domain is kept. The list carries no date or
// description, so Factorial roles are not scored.
//
// Flow and markup learned from career-ops (providers/factorial.mjs, MIT,
// (c) 2026 Santiago Fernández de Valderrama); see THIRD_PARTY_NOTICES.md.
// This is a fresh implementation.
//
// SSRF: only an explicit list of Factorial domains is fetched, redirects
// refused.

import {
  decodeEntities,
  inlineText,
  joinLocations,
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

const VENDOR = "factorial";
const DOMAINS = [
  "factorial.ae",
  "factorial.be",
  "factorial.ch",
  "factorial.co",
  "factorial.com",
  "factorial.es",
  "factorial.fr",
  "factorial.it",
  "factorial.ke",
  "factorial.mx",
  "factorial.pl",
  "factorial.rs",
  "factorialhr.ar",
  "factorialhr.cl",
  "factorialhr.co",
  "factorialhr.co.uk",
  "factorialhr.com",
  "factorialhr.com.ar",
  "factorialhr.com.br",
  "factorialhr.com.de",
  "factorialhr.de",
  "factorialhr.pt",
].sort((a, b) => b.length - a.length);
const TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "app",
  "api",
  "help",
  "blog",
  "status",
  "static",
]);
const POSTING_PATH_RE = /^\/job_posting\/[a-z0-9-]+\/?$/i;
const MAX_ROLES = 1000;

/** Tenant and domain of a Factorial board host, or null. */
function splitHost(
  hostname: string,
): { tenant: string; domain: string } | null {
  const host = hostname.toLowerCase();
  for (const domain of DOMAINS) {
    if (!host.endsWith(`.${domain}`)) continue;
    const tenant = host.slice(0, -(domain.length + 1));
    return TENANT_RE.test(tenant) && !RESERVED.has(tenant)
      ? { tenant, domain }
      : null;
  }
  return null;
}

/** The stored slug for a host: `.factorialhr.com` becomes `.factorial.com`. */
function slugOf(hostname: string): string | null {
  const s = splitHost(hostname);
  if (!s) return null;
  return `${s.tenant}.${s.domain === "factorialhr.com" ? "factorial.com" : s.domain}`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const slug = slugOf(url.hostname);
  if (!slug) return null;
  const job = POSTING_PATH_RE.test(url.pathname)
    ? /-(\d{1,15})\/?$/.exec(url.pathname)
    : null;
  return { slug, jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  return slugOf(slug) === slug ? `https://${slug}/` : "";
}

function attr(tag: string, name: string): string {
  const m = new RegExp(`\\s${name}=(?:'([^']*)'|"([^"]*)")`).exec(tag);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : "";
}

/** Parse a board's home page. Exported for tests. */
export function parseFactorialBoard(html: string, slug: string): AtsRole[] {
  const tenant = splitHost(slug)?.tenant;
  if (!tenant)
    throw new AtsFetchError(`factorial slug malformed: ${slug}`, VENDOR);
  const byUrl = new Map<
    string,
    { role: AtsRole; offices: string[]; remote: boolean }
  >();
  const groups = html.split(/data-target=['"]job-filters\.officeGroup['"]/);
  groups.forEach((group, i) => {
    const heading =
      i === 0
        ? ""
        : inlineText(/<h3[^>]*>([\s\S]*?)<\/h3>/.exec(group)?.[1] ?? "");
    for (const card of group
      .split(/<li\s+class=['"]job-offer-item\b/)
      .slice(1)) {
      const tag = card.slice(0, card.indexOf(">") + 1);
      let url: URL;
      try {
        url = new URL(attr(tag, "data-job-postings-url"));
      } catch {
        continue;
      }
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        !POSTING_PATH_RE.test(url.pathname)
      )
        continue;
      if (splitHost(url.hostname)?.tenant !== tenant) continue;
      const title = inlineText(
        /factorial__headingFontFamily[^>]*>([\s\S]*?)<\//.exec(card)?.[1] ?? "",
      );
      if (!title) continue;
      const office =
        heading ||
        attr(tag, "data-location-key")
          .replace(/^city:/, "")
          .trim();
      const key = url.href;
      let entry = byUrl.get(key);
      if (!entry) {
        const id = /-(\d{1,15})\/?$/.exec(url.pathname)?.[1] ?? key;
        entry = {
          role: {
            externalRoleId: id,
            title,
            location: null,
            departments: [],
            absoluteUrl: key,
            jdText: "",
            postedAt: null,
          },
          offices: [],
          remote: false,
        };
        byUrl.set(key, entry);
      }
      if (office && !entry.offices.includes(office)) entry.offices.push(office);
      entry.remote ||= attr(tag, "data-is-remote") === "true";
    }
  });
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const { role, offices, remote } of byUrl.values()) {
    if (seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    const places = [...offices];
    if (remote && !offices.some((o) => /\bremote\b/i.test(o)))
      places.push("Remote");
    roles.push({ ...role, location: joinLocations(places) });
  }
  if (roles.length === 0 && /\/job_posting\//i.test(html)) {
    throw new AtsFetchError(
      `factorial: ${slug} links to postings but none could be read`,
      VENDOR,
    );
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  if (slugOf(slug) !== slug)
    throw new AtsFetchError(`factorial slug malformed: ${slug}`, VENDOR);
  const html = await vendorText(VENDOR, `https://${slug}/`, {
    label: `${slug} board`,
    headers: { accept: "text/html" },
  });
  const roles = parseFactorialBoard(html, slug);
  return roles.length > MAX_ROLES
    ? markTruncated(roles.slice(0, MAX_ROLES))
    : roles;
}

export const factorialAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["careers.factorial.com", "casafari.factorialhr.pt"],
  vendor: VENDOR,
  displayName: "Factorial",
  parseUrl,
  fetchJobs,
  boardUrl,
};
