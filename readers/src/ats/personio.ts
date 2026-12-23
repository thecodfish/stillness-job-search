// Personio (AZI-299). A board lives at https://<slug>.jobs.personio.de (or
// .com, a separate board). The slug keeps the domain: "<label>" for .de and
// "<label>.com" for .com. Postings come from Personio's documented XML feed:
//
//   GET https://<host>/xml
//   <workzag-jobs><position>
//     <id>, <name>, <office>, <additionalOffices><office>…, <department>,
//     <jobDescriptions><jobDescription><name/><value>CDATA HTML</value>…,
//     <createdAt> (ISO 8601)
//   </position>…</workzag-jobs>
//
// One request is the whole board, JD included. The feed has no link, so it is
// built as https://<host>/job/<id> from a numeric id. A tenant can switch the
// feed off; that reads as an error (never a dead board) and the refresh keeps
// the saved link.
//
// Feed shape learned from career-ops (providers/personio.mjs, MIT, (c) 2026
// Santiago Fernández de Valderrama) and Personio's public feed docs; see
// THIRD_PARTY_NOTICES.md. This is a fresh implementation.
//
// SSRF: only <label>.jobs.personio.(de|com) is fetched, redirects refused.

import {
  dateOf,
  htmlText,
  inlineText,
  joinLocations,
  vendorText,
} from "./http-helpers";
import { blocks, maskCdata, openCount, tagText } from "./xml-helpers";
import {
  type AtsAdapter,
  type AtsRole,
  type AtsRoleList,
  type AtsUrlParts,
  AtsFetchError,
  markTruncated,
} from "./types";

const VENDOR = "personio";
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  "www",
  "api",
  "app",
  "static",
  "help",
  "support",
  "status",
]);
const MAX_ROLES = 2000;

function hostOf(slug: string): string | null {
  const [label, tld = "de", ...rest] = slug.split(".");
  if (rest.length || !LABEL_RE.test(label) || RESERVED.has(label)) return null;
  if (tld !== "de" && tld !== "com") return null;
  if (slug.endsWith(".de")) return null; // .de boards are stored without the suffix
  return `${label}.jobs.personio.${tld}`;
}

function parseUrl(raw: string): AtsUrlParts | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname
    .toLowerCase()
    .match(/^([a-z0-9-]+)\.jobs\.personio\.(de|com)$/);
  if (!m) return null;
  const slug = m[2] === "com" ? `${m[1]}.com` : m[1];
  if (!hostOf(slug)) return null;
  const job = url.pathname.match(/^\/job\/(\d{1,15})\/?$/);
  return { slug, jobId: job ? job[1] : null };
}

function boardUrl(slug: string): string {
  const host = hostOf(slug);
  return host ? `https://${host}/` : "";
}

/** Parse the /xml feed. Exported for tests. */
export function parsePersonioXml(xml: string, host: string): AtsRole[] {
  if (typeof xml !== "string" || !/<workzag-jobs\b/i.test(xml)) {
    throw new AtsFetchError(
      `personio: ${host}/xml is not a Personio feed`,
      VENDOR,
    );
  }
  const { masked, parts } = maskCdata(xml);
  if (!/<\/workzag-jobs\s*>|<workzag-jobs\b[^>]*\/>/i.test(masked)) {
    throw new AtsFetchError(`personio: ${host}/xml was cut short`, VENDOR);
  }
  const positions = blocks(masked, "position");
  if (positions.length !== openCount(masked, "position")) {
    throw new AtsFetchError(
      `personio: ${host}/xml has an unclosed position`,
      VENDOR,
    );
  }
  const roles: AtsRole[] = [];
  const seen = new Set<string>();
  for (const block of positions) {
    const descBlock =
      /<jobDescriptions\b[^>]*>([\s\S]*?)<\/jobDescriptions\s*>/i.exec(
        block,
      )?.[1] ?? "";
    const scalar = block.replace(
      /<jobDescriptions\b[^>]*>[\s\S]*?<\/jobDescriptions\s*>/gi,
      "",
    );
    const id = tagText(scalar, parts, "id");
    const title = inlineText(tagText(scalar, parts, "name"));
    if (!/^\d{1,15}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const offices = [
      ...scalar.matchAll(/<office\b[^>]*>([\s\S]*?)<\/office\s*>/gi),
    ].map((m) => inlineText(tagText(`<o>${m[1]}</o>`, parts, "o")));
    const jd = blocks(descBlock, "jobDescription")
      .map((d) => {
        const heading = inlineText(tagText(d, parts, "name"));
        const body = htmlText(tagText(d, parts, "value"));
        return body ? (heading ? `${heading}\n${body}` : body) : "";
      })
      .filter(Boolean)
      .join("\n\n");
    const department = inlineText(tagText(scalar, parts, "department"));
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(offices),
      departments: department ? [department] : [],
      absoluteUrl: `https://${host}/job/${id}`,
      jdText: jd,
      postedAt: dateOf(tagText(scalar, parts, "createdAt")),
    });
  }
  if (positions.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `personio: ${host}/xml has positions but none could be read`,
      VENDOR,
    );
  }
  return roles;
}

async function fetchJobs(slug: string): Promise<AtsRoleList> {
  const host = hostOf(slug);
  if (!host)
    throw new AtsFetchError(`personio slug malformed: ${slug}`, VENDOR);
  const xml = await vendorText(VENDOR, `https://${host}/xml`, {
    label: `${slug} feed`,
    headers: { accept: "application/xml, text/xml" },
  });
  const roles = parsePersonioXml(xml, host);
  return roles.length > MAX_ROLES
    ? markTruncated(roles.slice(0, MAX_ROLES))
    : roles;
}

export const personioAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["tado", "1komma5grad"],
  vendor: VENDOR,
  displayName: "Personio",
  parseUrl,
  fetchJobs,
  boardUrl,
};
