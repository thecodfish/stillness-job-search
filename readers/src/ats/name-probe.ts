// AZI-292 — Tier 2 ATS recovery: guess a board from the company's name.
//
// When discovery finds a careers page but no ATS link, and the careers page
// itself has no static link to one (Tier 1, ats-recovery.ts), the company
// often still runs a public board on Greenhouse, Ashby or Lever under a slug
// that is just its name ("airbnb", "dropbox", "linear"). We try a handful of
// slugs on those three vendors and accept a board only when it is clearly the
// same company:
//
//   Greenhouse  board metadata carries the company's name; it must match.
//   Ashby/Lever no name field, so most sampled postings must mention the
//               company by name. An empty board is never accepted.
//
// Bounded: at most MAX_CANDIDATES slugs x 3 vendors requests, all in
// parallel, each with its own timeout. Only the vendors' own API hosts are
// ever fetched, with a slug restricted to [a-z0-9-].

const PROBE_TIMEOUT_MS = 4000;
const MAX_CANDIDATES = 3;
const POSTING_SAMPLE = 5;
// Below this, a name is too generic to trust a text mention ("box", "ro").
const MIN_MENTION_NAME_LENGTH = 4;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

// Words a company tacks on or drops depending on context. Stripped from the
// end of a name before comparing or building slugs.
const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "ltd", "limited", "corp", "corporation",
  "co", "company", "plc", "gmbh", "ag", "sa", "hq", "group", "holdings",
]);

export type NameProbeVendor = "greenhouse" | "ashby" | "lever";

export type NameProbeHit = {
  vendor: NameProbeVendor;
  slug: string;
  /** Public board URL, parseable by the vendor's adapter. */
  boardUrl: string;
};

/** Lowercase words of a name with accents, punctuation and legal suffixes gone. */
export function nameWords(name: string): string[] {
  const words = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) {
    words.pop();
  }
  return words;
}

/** True when two company names are the same once normalized. */
export function namesMatch(a: string, b: string): boolean {
  const wa = nameWords(a);
  const wb = nameWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  return wa.join("") === wb.join("");
}

/** The registrable label of a website ("scale" for https://www.scale.com). */
function domainLabel(websiteUrl: string | null | undefined): string | null {
  if (!websiteUrl) return null;
  let host: string;
  try {
    host = new URL(websiteUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const labels = host.replace(/^www\./, "").split(".");
  if (labels.length < 2) return null;
  // Good enough for .com/.io/.ai; for "x.co.uk" this yields "co", which the
  // slug filter keeps but no board will match by name, so it costs a request.
  return labels[labels.length - 2];
}

/** Slugs to try, most likely first, at most MAX_CANDIDATES. */
export function candidateSlugs(
  companyName: string,
  websiteUrl?: string | null,
): string[] {
  const words = nameWords(companyName);
  const out: string[] = [];
  const add = (s: string | null) => {
    if (s && SLUG_RE.test(s) && !out.includes(s)) out.push(s);
  };
  add(words.join(""));
  add(domainLabel(websiteUrl));
  if (words.length > 1) add(words.join("-"));
  return out.slice(0, MAX_CANDIDATES);
}

function mentions(text: string, companyName: string): boolean {
  const phrase = nameWords(companyName).join(" ");
  if (phrase.replace(/ /g, "").length < MIN_MENTION_NAME_LENGTH) return false;
  const haystack = ` ${nameWords(text).join(" ")} `;
  return haystack.includes(` ${phrase} `);
}

/** True when most sampled postings mention the company by name. */
function postingsMentionCompany(texts: string[], companyName: string): boolean {
  const sample = texts.slice(0, POSTING_SAMPLE);
  if (sample.length === 0) return false;
  const hits = sample.filter((t) => mentions(t, companyName)).length;
  return hits * 2 > sample.length;
}

async function getJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

async function probeGreenhouse(slug: string, companyName: string): Promise<boolean> {
  const data = (await getJson(
    `https://boards-api.greenhouse.io/v1/boards/${slug}`,
  )) as { name?: unknown } | null;
  return typeof data?.name === "string" && namesMatch(data.name, companyName);
}

async function probeAshby(slug: string, companyName: string): Promise<boolean> {
  const data = (await getJson(
    `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
  )) as { jobs?: unknown } | null;
  if (!Array.isArray(data?.jobs)) return false;
  const texts = (data.jobs as Array<{ descriptionPlain?: unknown }>).map((j) =>
    typeof j?.descriptionPlain === "string" ? j.descriptionPlain : "",
  );
  return postingsMentionCompany(texts, companyName);
}

async function probeLever(slug: string, companyName: string): Promise<boolean> {
  const data = await getJson(
    `https://api.lever.co/v0/postings/${slug}?mode=json&limit=${POSTING_SAMPLE}`,
  );
  if (!Array.isArray(data)) return false;
  const texts = (data as Array<{ descriptionPlain?: unknown; additionalPlain?: unknown }>).map(
    (p) =>
      [p?.descriptionPlain, p?.additionalPlain]
        .filter((s): s is string => typeof s === "string")
        .join(" "),
  );
  return postingsMentionCompany(texts, companyName);
}

const PROBES: Array<{
  vendor: NameProbeVendor;
  probe: (slug: string, name: string) => Promise<boolean>;
  boardUrl: (slug: string) => string;
}> = [
  { vendor: "greenhouse", probe: probeGreenhouse, boardUrl: (s) => `https://boards.greenhouse.io/${s}` },
  { vendor: "ashby", probe: probeAshby, boardUrl: (s) => `https://jobs.ashbyhq.com/${s}` },
  { vendor: "lever", probe: probeLever, boardUrl: (s) => `https://jobs.lever.co/${s}` },
];

/**
 * Look for the company's board on Greenhouse, Ashby and Lever by name.
 * Returns the first confirmed hit (Greenhouse first, then Ashby, then Lever;
 * within a vendor, the most likely slug first) or null. Never throws.
 */
export async function probeAtsByName(
  companyName: string,
  websiteUrl?: string | null,
): Promise<NameProbeHit | null> {
  const slugs = candidateSlugs(companyName, websiteUrl);
  if (slugs.length === 0) return null;
  const attempts = PROBES.flatMap((p) =>
    slugs.map((slug) => ({ p, slug, ok: p.probe(slug, companyName).catch(() => false) })),
  );
  for (const a of attempts) {
    if (await a.ok) {
      return { vendor: a.p.vendor, slug: a.slug, boardUrl: a.p.boardUrl(a.slug) };
    }
  }
  return null;
}
