// src/cli.ts
import { readFileSync } from "node:fs";

// src/ats/types.ts
function markTruncated(roles) {
  return Object.assign(roles, { truncated: true });
}
function isTruncated(roles) {
  return roles.truncated === true;
}
var AtsFetchError = class extends Error {
  constructor(message2, vendor, status) {
    super(message2);
    this.vendor = vendor;
    this.status = status;
    this.name = "AtsFetchError";
  }
  vendor;
  status;
};
var DEAD_SLUG_STATUSES = /* @__PURE__ */ new Set([400, 404, 410, 422]);
function isDeadSlugStatus(status) {
  return status !== void 0 && DEAD_SLUG_STATUSES.has(status);
}
async function readVendorJson(res, vendor) {
  try {
    return await res.json();
  } catch (e) {
    throw new AtsFetchError(
      `invalid JSON from ${vendor}: ${e instanceof Error ? e.message : String(e)}`,
      vendor,
      res.status
    );
  }
}

// src/ats/greenhouse.ts
var GREENHOUSE_JOB_BOARD_HOSTS = /* @__PURE__ */ new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io"
]);
function parseGreenhouseUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!GREENHOUSE_JOB_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  const jobId = segments.length >= 3 && segments[1].toLowerCase() === "jobs" ? segments[2] : null;
  return { slug, jobId };
}
async function fetchGreenhouseJobs(slug) {
  const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`;
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching greenhouse slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "greenhouse"
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`greenhouse slug not found: ${slug}`, "greenhouse", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `greenhouse responded ${res.status} for slug ${slug}`,
      "greenhouse",
      res.status
    );
  }
  const data = await readVendorJson(res, "greenhouse");
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  return jobs.map(normalizeJob).filter((j) => j !== null);
}
function normalizeJob(raw) {
  if (raw.id == null || !raw.title || !raw.absolute_url) return null;
  const departments = Array.isArray(raw.departments) ? raw.departments.map((d) => typeof d?.name === "string" ? d.name : null).filter((n) => !!n) : [];
  const firstPublished = parseDate(raw.first_published);
  const posted = firstPublished ?? parseDate(raw.updated_at) ?? null;
  return {
    externalRoleId: String(raw.id),
    title: raw.title.trim(),
    location: typeof raw.location?.name === "string" ? raw.location.name : null,
    departments,
    absoluteUrl: raw.absolute_url,
    jdText: stripJdHtml(raw.content ?? ""),
    postedAt: posted,
    ...posted && !firstPublished ? { postedAtApproximate: true } : {}
  };
}
function parseDate(s) {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
function stripJdHtml(content) {
  if (!content) return "";
  const decoded = decodeHtmlEntities(content);
  const withBreaks = decoded.replace(/<\s*br\s*\/?\s*>/gi, "\n").replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\u2022 ");
  const noTags = withBreaks.replace(/<[^>]+>/g, "");
  const decodedAgain = decodeHtmlEntities(noTags);
  return decodedAgain.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function decodeHtmlEntities(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
function greenhouseBoardUrl(slug) {
  return `https://boards.greenhouse.io/${slug}`;
}
async function verifyGreenhouseSlug(slug) {
  try {
    const res = await fetch(greenhouseBoardUrl(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
var greenhouseAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["waymo", "toast"],
  vendor: "greenhouse",
  displayName: "Greenhouse",
  parseUrl: parseGreenhouseUrl,
  fetchJobs: fetchGreenhouseJobs,
  boardUrl: greenhouseBoardUrl,
  verifySlugExists: verifyGreenhouseSlug
};

// src/ats/lever.ts
var LEVER_JOB_BOARD_HOSTS = /* @__PURE__ */ new Set(["jobs.lever.co"]);
function parseUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!LEVER_JOB_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  const jobId = segments.length >= 2 ? segments[1] : null;
  return { slug, jobId };
}
async function fetchJobs(slug) {
  const url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`;
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching lever slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "lever"
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`lever slug not found: ${slug}`, "lever", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `lever responded ${res.status} for slug ${slug}`,
      "lever",
      res.status
    );
  }
  const data = await readVendorJson(res, "lever");
  const postings = Array.isArray(data) ? data : [];
  return postings.map(normalizePosting).filter((p) => p !== null);
}
function normalizePosting(raw) {
  if (!raw.id || !raw.text || !raw.hostedUrl) return null;
  const cat = raw.categories ?? null;
  const departments = Array.from(
    new Set(
      [cat?.department, cat?.team].filter((s) => typeof s === "string" && s.length > 0)
    )
  );
  const postedAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? new Date(raw.createdAt) : null;
  const jdText = raw.descriptionPlain?.trim() ?? stripBasicHtml(raw.description ?? "");
  return {
    externalRoleId: raw.id,
    title: raw.text.trim(),
    location: typeof cat?.location === "string" ? cat.location : null,
    departments,
    absoluteUrl: raw.hostedUrl,
    jdText,
    postedAt,
    compensation: formatLeverComp(raw)
  };
}
function formatLeverComp(raw) {
  const desc = raw.salaryDescriptionPlain?.trim();
  if (desc) return desc;
  const sr = raw.salaryRange;
  if (sr && typeof sr.min === "number" && typeof sr.max === "number" && sr.min >= 1e3 && sr.max >= 1e3) {
    const fmt = (n) => `$${n.toLocaleString("en-US")}`;
    return `${fmt(sr.min)} \u2013 ${fmt(sr.max)}`;
  }
  return null;
}
function stripBasicHtml(html) {
  if (!html) return "";
  return html.replace(/<\s*br\s*\/?\s*>/gi, "\n").replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\u2022 ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
function boardUrl(slug) {
  return `https://jobs.lever.co/${slug}`;
}
async function verifySlugExists(slug) {
  try {
    const res = await fetch(boardUrl(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
var leverAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["spotify", "ro"],
  vendor: "lever",
  displayName: "Lever",
  parseUrl,
  fetchJobs,
  boardUrl,
  verifySlugExists
};

// src/ats/ashby.ts
var ASHBY_JOB_BOARD_HOSTS = /* @__PURE__ */ new Set(["jobs.ashbyhq.com"]);
function parseUrl2(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!ASHBY_JOB_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  const jobId = segments.length >= 2 ? segments[1] : null;
  return { slug, jobId };
}
async function fetchJobs2(slug) {
  const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`;
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching ashby slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "ashby"
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`ashby slug not found: ${slug}`, "ashby", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `ashby responded ${res.status} for slug ${slug}`,
      "ashby",
      res.status
    );
  }
  const data = await readVendorJson(res, "ashby");
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  return jobs.filter((j) => j.isListed !== false).map(normalizePosting2).filter((p) => p !== null);
}
function normalizePosting2(raw) {
  if (!raw.id || !raw.title) return null;
  const departments = Array.from(
    new Set(
      [raw.department, raw.team].filter((s) => typeof s === "string" && s.length > 0)
    )
  );
  const absoluteUrl = raw.jobUrl ?? raw.applyUrl ?? null;
  if (!absoluteUrl) return null;
  const jdText = (raw.descriptionPlain?.trim() ?? "") || stripBasicHtml2(raw.descriptionHtml ?? "");
  const postedAt = raw.publishedAt ? parseDate2(raw.publishedAt) : null;
  const compensation = raw.compensation?.compensationTierSummary?.trim() || raw.compensation?.scrapeableCompensationSalarySummary?.trim() || null;
  return {
    externalRoleId: raw.id,
    title: raw.title.trim(),
    location: typeof raw.location === "string" && raw.location.length > 0 ? raw.location : null,
    departments,
    absoluteUrl,
    jdText,
    postedAt,
    compensation
  };
}
function parseDate2(s) {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
function stripBasicHtml2(html) {
  if (!html) return "";
  return html.replace(/<\s*br\s*\/?\s*>/gi, "\n").replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\u2022 ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
function boardUrl2(slug) {
  return `https://jobs.ashbyhq.com/${slug}`;
}
async function verifySlugExists2(slug) {
  try {
    const res = await fetch(boardUrl2(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
var ashbyAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["ramp", "notion"],
  vendor: "ashby",
  displayName: "Ashby",
  parseUrl: parseUrl2,
  fetchJobs: fetchJobs2,
  boardUrl: boardUrl2,
  verifySlugExists: verifySlugExists2
};

// src/ats/smartrecruiters.ts
var SMARTRECRUITERS_BOARD_HOSTS = /* @__PURE__ */ new Set(["careers.smartrecruiters.com"]);
var PAGE_SIZE = 100;
function parseUrl3(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!SMARTRECRUITERS_BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  const jobId = segments.length >= 2 ? segments[1].split("-")[0] : null;
  return { slug, jobId: jobId || null };
}
async function fetchJobs3(slug) {
  const collected = [];
  let offset = 0;
  let exhausted = false;
  for (let page = 0; page < 10; page++) {
    const url = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=${PAGE_SIZE}&offset=${offset}`;
    let res;
    try {
      res = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching smartrecruiters slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
        "smartrecruiters"
      );
    }
    if (res.status === 404) {
      throw new AtsFetchError(
        `smartrecruiters slug not found: ${slug}`,
        "smartrecruiters",
        404
      );
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `smartrecruiters responded ${res.status} for slug ${slug}`,
        "smartrecruiters",
        res.status
      );
    }
    const data = await readVendorJson(res, "smartrecruiters");
    const page_rows = Array.isArray(data.content) ? data.content : [];
    collected.push(...page_rows);
    const total = typeof data.totalFound === "number" ? data.totalFound : collected.length;
    offset += page_rows.length;
    if (page_rows.length === 0 || offset >= total) {
      exhausted = true;
      break;
    }
  }
  const roles = collected.map((raw) => normalizePosting3(raw, slug)).filter((p) => p !== null);
  return exhausted ? roles : markTruncated(roles);
}
function normalizePosting3(raw, slug) {
  if (!raw.id || !raw.name) return null;
  const departments = Array.from(
    new Set(
      [raw.department?.label, raw.function?.label].filter((s) => typeof s === "string" && s.length > 0)
    )
  );
  const location = formatLocation(raw.location ?? null);
  const absoluteUrl = raw.postingUrl ?? raw.applyUrl ?? `https://careers.smartrecruiters.com/${slug}/${raw.id}`;
  const postedAt = raw.releasedDate ? parseDate3(raw.releasedDate) : null;
  return {
    externalRoleId: raw.id,
    title: raw.name.trim(),
    location,
    departments,
    absoluteUrl,
    // Intentionally empty — see the file-level comment. The list
    // endpoint doesn't return JD text; per-posting detail fetches are
    // deferred to whichever consumer actually needs the body.
    jdText: "",
    postedAt
  };
}
function formatLocation(loc) {
  if (!loc) return null;
  if (loc.remote) {
    const where = [loc.city, loc.region, loc.country].filter((s) => typeof s === "string" && s.length > 0).join(", ");
    return where ? `Remote \xB7 ${where}` : "Remote";
  }
  const parts = [loc.city, loc.region, loc.country].filter(
    (s) => typeof s === "string" && s.length > 0
  );
  return parts.length > 0 ? parts.join(", ") : null;
}
function parseDate3(s) {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
function boardUrl3(slug) {
  return `https://careers.smartrecruiters.com/${slug}`;
}
async function verifySlugExists3(slug) {
  try {
    const res = await fetch(boardUrl3(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
var smartrecruitersAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["freshworks", "ServiceNow"],
  vendor: "smartrecruiters",
  displayName: "SmartRecruiters",
  parseUrl: parseUrl3,
  fetchJobs: fetchJobs3,
  boardUrl: boardUrl3,
  verifySlugExists: verifySlugExists3
};

// src/ats/workable.ts
var WORKABLE_APPLY_HOST = "apply.workable.com";
var WORKABLE_JOBS_HOST = "jobs.workable.com";
var WORKABLE_BRANDED_SUFFIX = ".workable.com";
var JOBS_SLUG_PREFIX = "jobs:";
var SLUG_SEP = ":";
var MAX_PAGES = 25;
var WORKABLE_RESERVED_SUBDOMAINS = /* @__PURE__ */ new Set([
  "www",
  "apply",
  "jobs",
  "blog",
  "help",
  "developers",
  "resources",
  "status",
  "accounts",
  "gateway"
]);
function parseWorkableUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  if (host === WORKABLE_JOBS_HOST) {
    if (segments[0]?.toLowerCase() !== "company") return null;
    const accountId = segments[1];
    const tail = segments[2];
    const m = tail?.match(/^jobs-at-(.+)$/i);
    const vanity = m?.[1];
    if (!accountId || !vanity) return null;
    return {
      slug: `${JOBS_SLUG_PREFIX}${accountId}${SLUG_SEP}${vanity}`,
      jobId: null
    };
  }
  if (host === WORKABLE_APPLY_HOST) {
    if (segments.length === 0) return null;
    const slug = segments[0];
    if (!slug) return null;
    const jobId = segments.length >= 3 && segments[1].toLowerCase() === "j" ? segments[2] : null;
    return { slug, jobId };
  }
  if (host.endsWith(WORKABLE_BRANDED_SUFFIX) && host !== "workable.com") {
    const slug = host.slice(0, -WORKABLE_BRANDED_SUFFIX.length);
    if (!slug || WORKABLE_RESERVED_SUBDOMAINS.has(slug)) return null;
    return { slug, jobId: null };
  }
  return null;
}
async function fetchJobs4(slug) {
  if (slug.startsWith(JOBS_SLUG_PREFIX)) {
    return fetchJobsViaJobsHost(slug);
  }
  return fetchJobsViaApplyHost(slug);
}
async function fetchJobsViaApplyHost(slug) {
  const url = `https://${WORKABLE_APPLY_HOST}/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`;
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching workable slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "workable"
    );
  }
  if (res.status === 404) {
    throw new AtsFetchError(`workable slug not found: ${slug}`, "workable", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `workable responded ${res.status} for slug ${slug}`,
      "workable",
      res.status
    );
  }
  const data = await readVendorJson(res, "workable");
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  const byId = /* @__PURE__ */ new Map();
  for (const j of jobs) {
    const role = normalizePosting4(j);
    if (!role) continue;
    const where = role.location;
    const existing = byId.get(role.externalRoleId);
    if (existing) {
      if (where && !existing.wheres.includes(where)) existing.wheres.push(where);
      existing.remote = existing.remote || !!j.telecommuting;
    } else {
      byId.set(role.externalRoleId, {
        role,
        wheres: where ? [where] : [],
        remote: !!j.telecommuting
      });
    }
  }
  return Array.from(byId.values()).map(({ role, wheres, remote }) => {
    const where = wheres.join(" \xB7 ");
    const location = remote ? where ? `Remote \xB7 ${where}` : "Remote" : where || null;
    return { ...role, location };
  });
}
function normalizePosting4(raw) {
  const externalRoleId = raw.shortcode ?? raw.code ?? raw.id;
  if (!externalRoleId || !raw.title) return null;
  const departments = [raw.department].filter((s) => typeof s === "string" && s.length > 0);
  const location = formatLocation2(raw, raw.locations?.[0] ?? null);
  const absoluteUrl = raw.url ?? raw.shortlink ?? raw.application_url ?? `https://apply.workable.com/j/${externalRoleId}`;
  const jdText = composeJdText(raw);
  const postedAt = parseDate4(raw.published_on ?? raw.created_at);
  return {
    externalRoleId,
    title: raw.title.trim(),
    location,
    departments,
    absoluteUrl,
    jdText,
    postedAt
  };
}
function composeJdText(raw) {
  if (raw.description_plain && raw.description_plain.trim()) {
    return raw.description_plain.trim();
  }
  if (raw.description_text && raw.description_text.trim()) {
    return raw.description_text.trim();
  }
  const sections = [raw.description, raw.requirements, raw.benefits].filter((s) => typeof s === "string" && s.length > 0).map(stripBasicHtml3).filter(Boolean);
  return sections.join("\n\n").trim();
}
function formatLocation2(job, loc) {
  const city = loc?.city ?? job.city;
  const region = loc?.region ?? job.state;
  const country = loc?.country ?? job.country;
  const where = [city, region, country].filter((s) => typeof s === "string" && s.length > 0).join(", ");
  return where || null;
}
function parseDate4(s) {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
function stripBasicHtml3(html) {
  if (!html) return "";
  return html.replace(/<\s*br\s*\/?\s*>/gi, "\n").replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\u2022 ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
function decodeJobsSlug(slug) {
  if (!slug.startsWith(JOBS_SLUG_PREFIX)) return null;
  const rest = slug.slice(JOBS_SLUG_PREFIX.length);
  const idx = rest.indexOf(SLUG_SEP);
  const accountId = idx === -1 ? rest : rest.slice(0, idx);
  const vanity = idx === -1 ? "" : rest.slice(idx + 1);
  if (!accountId) return null;
  return { accountId, vanity };
}
async function fetchJobsViaJobsHost(slug) {
  const parts = decodeJobsSlug(slug);
  if (!parts) {
    throw new AtsFetchError(`workable jobs slug malformed: ${slug}`, "workable");
  }
  const { accountId } = parts;
  const base2 = `https://${WORKABLE_JOBS_HOST}/api/v1/companies/${encodeURIComponent(accountId)}`;
  const collected = [];
  let nextPageToken = null;
  let exhausted = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = nextPageToken ? `${base2}?pageToken=${encodeURIComponent(nextPageToken)}` : base2;
    let res;
    try {
      res = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching workable jobs accountId ${accountId}: ${e instanceof Error ? e.message : String(e)}`,
        "workable"
      );
    }
    if (res.status === 404) {
      throw new AtsFetchError(
        `workable jobs accountId not found: ${accountId}`,
        "workable",
        404
      );
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `workable jobs responded ${res.status} for accountId ${accountId}`,
        "workable",
        res.status
      );
    }
    const data = await readVendorJson(res, "workable");
    const jobs = Array.isArray(data.jobs) ? data.jobs : [];
    collected.push(...jobs);
    nextPageToken = data.nextPageToken ?? null;
    if (!nextPageToken || jobs.length === 0) {
      exhausted = true;
      break;
    }
  }
  const roles = collected.map(normalizeJobsHostPosting).filter((p) => p !== null);
  return exhausted ? roles : markTruncated(roles);
}
function normalizeJobsHostPosting(raw) {
  const externalRoleId = raw.id?.trim();
  if (!externalRoleId || !raw.title) return null;
  if (raw.state && raw.state !== "published") return null;
  const departments = raw.department?.trim() ? [raw.department.trim()] : [];
  const location = formatJobsHostLocation(raw);
  const absoluteUrl = raw.url?.trim() ?? "";
  return {
    externalRoleId,
    title: raw.title.trim(),
    location,
    departments,
    absoluteUrl,
    // JD text comes inline on this backend — no detail fetch needed.
    jdText: raw.description ? stripBasicHtml3(raw.description) : "",
    postedAt: parseDate4(raw.created)
  };
}
function formatJobsHostLocation(raw) {
  const list = (raw.locations ?? []).map((l) => l?.trim()).filter((l) => !!l && l !== "TELECOMMUTE");
  const remote = raw.workplace?.toLowerCase() === "remote" || (raw.locations ?? []).includes("TELECOMMUTE");
  const unique = Array.from(new Set(list));
  if (unique.length > 0) {
    return remote ? `Remote \xB7 ${unique.join(" \xB7 ")}` : unique.join(" \xB7 ");
  }
  const loc = raw.location;
  if (loc) {
    const parts = [loc.city, loc.subregion, loc.countryName].filter((s) => !!s);
    const where = parts.join(", ");
    if (where) return remote ? `Remote \xB7 ${where}` : where;
  }
  return remote ? "Remote" : null;
}
function boardUrl4(slug) {
  const jobs = decodeJobsSlug(slug);
  if (jobs) {
    return jobs.vanity ? `https://${WORKABLE_JOBS_HOST}/company/${jobs.accountId}/jobs-at-${jobs.vanity}` : `https://${WORKABLE_JOBS_HOST}/company/${jobs.accountId}`;
  }
  return `https://${WORKABLE_APPLY_HOST}/${slug}`;
}
async function verifySlugExists4(slug) {
  try {
    const res = await fetch(boardUrl4(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
var workableAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["huggingface", "skylight-frame"],
  vendor: "workable",
  displayName: "Workable",
  parseUrl: parseWorkableUrl,
  fetchJobs: fetchJobs4,
  boardUrl: boardUrl4,
  verifySlugExists: verifySlugExists4
};

// src/ats/workday.ts
var WORKDAY_HOST_SUFFIX = ".myworkdayjobs.com";
var WORKDAY_POD_RE = /^wd\d+$/;
var WORKDAY_LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
var SLUG_SEPARATOR = "|";
var LIST_PAGE_SIZE = 20;
var MAX_ROLES_PER_BOARD = 300;
var MAX_PAGES2 = 20;
var SITE_HOST_SUFFIX = ".myworkdaysite.com";
var SITE_KIND = "site";
var WORKDAY_ID_RE = /^[A-Za-z0-9_-]+$/;
function encodeSlug(parts) {
  const base2 = `${parts.tenant}${SLUG_SEPARATOR}${parts.pod}${SLUG_SEPARATOR}${parts.site}`;
  return parts.kind === "site" ? `${base2}${SLUG_SEPARATOR}${SITE_KIND}` : base2;
}
function decodeSlug(slug) {
  const pieces = slug.split(SLUG_SEPARATOR);
  if (pieces.length !== 3 && pieces.length !== 4) return null;
  const [tenant, pod, site, marker] = pieces;
  if (!tenant || !pod || !site) return null;
  if (!WORKDAY_POD_RE.test(pod)) return null;
  if (!WORKDAY_ID_RE.test(tenant) || !WORKDAY_ID_RE.test(site)) return null;
  if (pieces.length === 4 && marker !== SITE_KIND) return null;
  return { tenant, pod, site, kind: pieces.length === 4 ? "site" : "jobs" };
}
function origin(parts) {
  return parts.kind === "site" ? `https://${parts.pod}${SITE_HOST_SUFFIX}` : `https://${parts.tenant}.${parts.pod}${WORKDAY_HOST_SUFFIX}`;
}
function publicBase(parts) {
  return parts.kind === "site" ? `${origin(parts)}/recruiting/${parts.tenant}/${parts.site}` : `${origin(parts)}/${parts.site}`;
}
function cxsBase(parts) {
  return `${origin(parts)}/wday/cxs/${encodeURIComponent(parts.tenant)}/${encodeURIComponent(parts.site)}`;
}
function parseUrl4(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  let tenant;
  let pod;
  let kind;
  let i = 0;
  if (host.endsWith(WORKDAY_HOST_SUFFIX)) {
    const labels = host.slice(0, -WORKDAY_HOST_SUFFIX.length).split(".");
    if (labels.length !== 2) return null;
    [tenant, pod] = labels;
    kind = "jobs";
  } else if (host.endsWith(SITE_HOST_SUFFIX)) {
    const labels = host.slice(0, -SITE_HOST_SUFFIX.length).split(".");
    if (labels.length !== 1) return null;
    pod = labels[0];
    kind = "site";
    tenant = "";
  } else {
    return null;
  }
  if (!WORKDAY_POD_RE.test(pod)) return null;
  if (segments[i] && WORKDAY_LOCALE_RE.test(segments[i])) i++;
  let site;
  if (segments[i] === "wday" && segments[i + 1] === "cxs") {
    const pathTenant = segments[i + 2];
    site = segments[i + 3];
    if (!pathTenant) return null;
    if (kind === "jobs" && pathTenant.toLowerCase() !== tenant.toLowerCase()) {
      return null;
    }
    if (kind === "site") tenant = pathTenant;
    i += 4;
  } else if (kind === "site") {
    if (segments[i] !== "recruiting") return null;
    tenant = segments[i + 1] ?? "";
    site = segments[i + 2];
    i += 3;
  } else {
    site = segments[i];
    i++;
  }
  if (!tenant || !site) return null;
  if (!WORKDAY_ID_RE.test(tenant) || !WORKDAY_ID_RE.test(site)) return null;
  let jobId = null;
  if (segments[i] === "job" && segments.length > i + 1) {
    const last = segments[segments.length - 1];
    const match = last.match(/_([A-Za-z0-9-]+)$/);
    if (match) jobId = match[1];
  }
  return { slug: encodeSlug({ tenant, pod, site, kind }), jobId };
}
var WORKDAY_INTER_PAGE_DELAY_MS = 1e3;
var RETRY_DELAYS_MS = [1e3, 3e3, 6e3];
var MAX_RETRY_AFTER_MS = 1e4;
var WORKDAY_RETRY_BUDGET_MS = 15e3;
var BROWSER_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
function workdayHeaders(parts) {
  const base2 = publicBase(parts);
  return {
    accept: "application/json",
    "accept-language": "en-US,en;q=0.9",
    "user-agent": BROWSER_USER_AGENT,
    origin: new URL(base2).origin,
    referer: `${base2}/`
  };
}
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function isRetryableStatus(status) {
  return status === 429 || status === 408 || status >= 500;
}
function retryAfterMs(res) {
  const raw = res.headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1e3, MAX_RETRY_AFTER_MS);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
  return null;
}
async function bodySnippet(res) {
  try {
    return (await res.text()).slice(0, 120).replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}
async function postListPage(endpoint, headers, body, label, budget) {
  for (let attempt = 0; ; attempt++) {
    let res = null;
    let networkError = null;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body
      });
    } catch (e) {
      networkError = e instanceof Error ? e.message : String(e);
    }
    if (res && res.ok) return readVendorJson(res, "workday");
    if (res && res.status === 404) {
      throw new AtsFetchError(`workday tenant or site not found: ${label}`, "workday", 404);
    }
    const firewallBlock = res !== null && res.status === 429 && retryAfterMs(res) === null;
    const retryable = networkError !== null || res !== null && isRetryableStatus(res.status) && !firewallBlock;
    const wait = (res && retryAfterMs(res)) ?? RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    if (retryable && attempt < RETRY_DELAYS_MS.length && budget.spentMs + wait <= WORKDAY_RETRY_BUDGET_MS) {
      if (res) await bodySnippet(res);
      budget.spentMs += wait;
      await sleep(wait);
      continue;
    }
    if (networkError !== null) {
      throw new AtsFetchError(
        `network error fetching workday ${label} after ${attempt + 1} tries: ${networkError}`,
        "workday"
      );
    }
    const status = res.status;
    const snippet = await bodySnippet(res);
    throw new AtsFetchError(
      `workday responded ${status} for ${label} after ${attempt + 1} tries${snippet ? `: ${snippet}` : ""}`,
      "workday",
      status
    );
  }
}
async function fetchJobs5(slug) {
  const parts = decodeSlug(slug);
  if (!parts) {
    throw new AtsFetchError(
      `workday slug malformed: ${slug}`,
      "workday"
    );
  }
  const { tenant, site } = parts;
  const label = `${tenant}/${site}`;
  const endpoint = `${cxsBase(parts)}/jobs`;
  const headers = workdayHeaders(parts);
  const budget = { spentMs: 0 };
  const collected = [];
  let offset = 0;
  let exhausted = false;
  let reportedTotal = null;
  for (let page = 0; page < MAX_PAGES2; page++) {
    if (page > 0) await sleep(WORKDAY_INTER_PAGE_DELAY_MS);
    let data;
    try {
      data = await postListPage(
        endpoint,
        headers,
        JSON.stringify({ appliedFacets: {}, limit: LIST_PAGE_SIZE, offset, searchText: "" }),
        label,
        budget
      );
    } catch (e) {
      if (page === 0 || e instanceof AtsFetchError && e.status === 404) throw e;
      break;
    }
    const pageRows = Array.isArray(data.jobPostings) ? data.jobPostings : [];
    collected.push(...pageRows);
    if (page === 0 && typeof data.total === "number" && data.total > 0) {
      reportedTotal = data.total;
    }
    offset += pageRows.length;
    const lastPage = pageRows.length === 0 || (reportedTotal !== null ? offset >= reportedTotal : pageRows.length < LIST_PAGE_SIZE);
    if (lastPage) {
      exhausted = true;
      break;
    }
    if (collected.length >= MAX_ROLES_PER_BOARD) break;
  }
  const now = /* @__PURE__ */ new Date();
  const roles = collected.slice(0, MAX_ROLES_PER_BOARD).map((raw) => normalizePosting5(raw, parts, now)).filter((p) => p !== null);
  return exhausted && collected.length <= MAX_ROLES_PER_BOARD ? roles : markTruncated(roles);
}
function normalizePosting5(raw, parts, now) {
  const externalRoleId = raw.bulletFields?.[0]?.trim() || raw.externalPath?.trim();
  if (!externalRoleId || !raw.title) return null;
  const absoluteUrl = raw.externalPath ? `${publicBase(parts)}${raw.externalPath}` : boardUrl5(encodeSlug(parts));
  return {
    externalRoleId,
    title: raw.title.trim(),
    location: raw.locationsText?.trim() || null,
    // Workday surfaces "Job Category" only in the facets aggregation,
    // not on the per-posting list row. Departments stay empty unless a
    // future detail-fetch consumer adds them.
    departments: [],
    absoluteUrl,
    jdText: "",
    postedAt: parseRelativePostedOn(raw.postedOn, now),
    // AZI-283: "N months ago" is a 30-day-granularity guess, not a date.
    .../month/i.test(raw.postedOn ?? "") ? { postedAtApproximate: true } : {}
  };
}
function parseRelativePostedOn(raw, now) {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/^posted\s+/, "").trim();
  if (s === "today") return new Date(now.getTime());
  if (s === "yesterday") return daysAgo(now, 1);
  const days = s.match(/^(\d+)\s+days?\s+ago$/);
  if (days) return daysAgo(now, Number(days[1]));
  const months = s.match(/^(\d+)\s+months?\s+ago$/);
  if (months) return daysAgo(now, Number(months[1]) * 30);
  return null;
}
function daysAgo(now, n) {
  return new Date(now.getTime() - n * 24 * 60 * 60 * 1e3);
}
function boardUrl5(slug) {
  const parts = decodeSlug(slug);
  if (!parts) {
    return `https://${slug}`;
  }
  return publicBase(parts);
}
async function verifySlugExists5(slug) {
  const parts = decodeSlug(slug);
  if (!parts) return false;
  try {
    const res = await fetch(boardUrl5(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
async function fetchRoleDetail(absoluteUrl) {
  const parsed = parseUrl4(absoluteUrl);
  if (!parsed) return null;
  const parts = decodeSlug(parsed.slug);
  if (!parts) return null;
  let pathname;
  try {
    pathname = new URL(absoluteUrl).pathname;
  } catch {
    return null;
  }
  const jobIdx = pathname.indexOf("/job/");
  if (jobIdx < 0) return null;
  const cxsUrl = `${cxsBase(parts)}${pathname.slice(jobIdx)}`;
  let res;
  try {
    res = await fetch(cxsUrl, {
      headers: workdayHeaders(parts),
      signal: AbortSignal.timeout(6e3)
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let data;
  try {
    data = await res.json();
  } catch {
    return null;
  }
  const jdText = stripWorkdayHtml(data.jobPostingInfo?.jobDescription ?? "");
  return jdText ? { jdText } : null;
}
function stripWorkdayHtml(html) {
  if (!html) return "";
  return html.replace(/<\s*br\s*\/?\s*>/gi, "\n").replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\u2022 ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
var workdayAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["salesforce|wd12|External_Career_Site", "nvidia|wd5|NVIDIAExternalCareerSite"],
  vendor: "workday",
  displayName: "Workday",
  parseUrl: parseUrl4,
  fetchJobs: fetchJobs5,
  boardUrl: boardUrl5,
  verifySlugExists: verifySlugExists5,
  fetchRoleDetail
};

// src/ats/gem.ts
var GEM_HOST = "jobs.gem.com";
var GEM_GRAPHQL = "https://jobs.gem.com/api/public/graphql/batch";
var JOB_BOARD_LIST_QUERY = `query JobBoardList($boardId: String!) {
  oatsExternalJobPostings(boardId: $boardId) {
    jobPostings {
      id
      extId
      title
      locations {
        city
        isoCountry
        isRemote
        name
      }
      job {
        department { name }
        locationType
        employmentType
      }
    }
  }
}`;
function parseUrl5(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.hostname.toLowerCase() !== GEM_HOST) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const slug = segments[0];
  if (!slug) return null;
  const jobId = segments.length >= 2 ? segments[1] : null;
  return { slug, jobId: jobId || null };
}
async function fetchJobs6(slug) {
  const body = JSON.stringify([
    {
      operationName: "JobBoardList",
      variables: { boardId: slug },
      query: JOB_BOARD_LIST_QUERY
    }
  ]);
  let res;
  try {
    res = await fetch(GEM_GRAPHQL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        // Gem's frontend signals batch with this header. Required:
        // without it, the endpoint returns a different (non-array)
        // shape that breaks parsing.
        batch: "true"
      },
      body
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching gem slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "gem"
    );
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `gem responded ${res.status} for slug ${slug}`,
      "gem",
      res.status
    );
  }
  const batch = await readVendorJson(res, "gem");
  const first = Array.isArray(batch) ? batch[0] : void 0;
  if (!first) {
    throw new AtsFetchError(
      `gem returned empty batch for ${slug}`,
      "gem"
    );
  }
  if (first.errors?.length) {
    const msg = first.errors.map((e) => e.message ?? "").filter(Boolean).join("; ");
    const looksLikeNotFound = /not.?found|no .*board|does not exist/i.test(msg);
    throw new AtsFetchError(
      `gem graphql error for ${slug}: ${msg}`,
      "gem",
      looksLikeNotFound ? 404 : void 0
    );
  }
  const postings = first.data?.oatsExternalJobPostings?.jobPostings ?? [];
  return postings.map((p) => normalizePosting6(p, slug)).filter((p) => p !== null);
}
function normalizePosting6(raw, slug) {
  const externalRoleId = raw.id?.trim();
  if (!externalRoleId || !raw.title) return null;
  const department = raw.job?.department?.name?.trim();
  const departments = department ? [department] : [];
  return {
    externalRoleId,
    title: raw.title.trim(),
    location: formatLocation3(raw.locations, raw.job?.locationType),
    departments,
    absoluteUrl: `https://${GEM_HOST}/${slug}/${externalRoleId}`,
    // List endpoint omits both. Deferred to AZI-31's per-role detail
    // strategy when fit-grouping needs JD text. postedAt left null
    // rather than guessed; the cache's first_seen_at acts as a
    // reasonable lower-bound proxy for "when did we first see this".
    jdText: "",
    postedAt: null
  };
}
function formatLocation3(locs, locationType) {
  const wheres = (locs ?? []).map((l) => {
    const parts = [l.city, l.isoCountry].filter(
      (s) => typeof s === "string" && s.length > 0
    );
    if (parts.length > 0) return parts.join(", ");
    return l.name?.trim() ?? "";
  }).filter((s) => s.length > 0);
  const unique = Array.from(new Set(wheres));
  const where = unique.join(" \xB7 ");
  const isRemote = locationType?.toLowerCase() === "remote" || (locs?.some((l) => l.isRemote) ?? false);
  if (isRemote) {
    return where ? `Remote \xB7 ${where}` : "Remote";
  }
  return where || null;
}
function boardUrl6(slug) {
  return `https://${GEM_HOST}/${slug}`;
}
var gemAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["retool", "linktree"],
  vendor: "gem",
  displayName: "Gem",
  parseUrl: parseUrl5,
  fetchJobs: fetchJobs6,
  boardUrl: boardUrl6
  // No verifySlugExists — Gem's GraphQL surfaces unknown slugs via
  // errors[] in fetchJobs, which we map to 404. The other adapters
  // need verifySlugExists because some return 200 [] indistinguishable
  // from a real empty board; that doesn't apply here.
};

// src/ats/rippling.ts
var RIPPLING_HOST = "ats.rippling.com";
var LOCALE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;
var PAGE_SIZE2 = 50;
var MAX_PAGES3 = 20;
function parseRipplingUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.hostname.toLowerCase() !== RIPPLING_HOST) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  let i = 0;
  if (segments[i] && LOCALE_RE.test(segments[i])) i++;
  const slug = segments[i];
  if (!slug) return null;
  i++;
  let jobId = null;
  if (segments[i] === "jobs" && segments[i + 1]) {
    jobId = segments[i + 1];
  }
  return { slug, jobId };
}
async function fetchJobs7(slug) {
  const collected = [];
  let exhausted = false;
  for (let page = 0; page < MAX_PAGES3; page++) {
    const url = `https://${RIPPLING_HOST}/api/v2/board/${encodeURIComponent(slug)}/jobs?page=${page}&pageSize=${PAGE_SIZE2}`;
    let res;
    try {
      res = await fetch(url, { headers: { accept: "application/json" } });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching rippling slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
        "rippling"
      );
    }
    if (res.status === 404) {
      throw new AtsFetchError(
        `rippling board not found: ${slug}`,
        "rippling",
        404
      );
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `rippling responded ${res.status} for slug ${slug}`,
        "rippling",
        res.status
      );
    }
    const data = await readVendorJson(res, "rippling");
    const items = Array.isArray(data.items) ? data.items : [];
    collected.push(...items);
    const totalPages = typeof data.totalPages === "number" ? data.totalPages : page + 1;
    if (items.length === 0 || page + 1 >= totalPages) {
      exhausted = true;
      break;
    }
  }
  const roles = collected.map((raw) => normalizePosting7(raw, slug)).filter((p) => p !== null);
  return exhausted ? roles : markTruncated(roles);
}
function normalizePosting7(raw, slug) {
  const externalRoleId = raw.id?.trim();
  if (!externalRoleId || !raw.name) return null;
  const department = raw.department?.name?.trim();
  const departments = department ? [department] : [];
  return {
    externalRoleId,
    title: raw.name.trim(),
    location: formatLocation4(raw.locations),
    departments,
    // The list response hands us the canonical posting URL directly;
    // fall back to the stable construction if it's ever missing.
    absoluteUrl: raw.url?.trim() || `https://${RIPPLING_HOST}/${slug}/jobs/${externalRoleId}`,
    jdText: "",
    postedAt: null
  };
}
function formatLocation4(locs) {
  const labels = (locs ?? []).map((l) => {
    const base2 = l.name?.trim() || [l.city, l.state, l.country].filter((s) => typeof s === "string" && s.length > 0).join(", ");
    if (!base2) return "";
    const isRemote = l.workplaceType?.toUpperCase() === "REMOTE";
    return isRemote && !/remote/i.test(base2) ? `Remote \xB7 ${base2}` : base2;
  }).filter((s) => s.length > 0);
  const unique = Array.from(new Set(labels));
  return unique.length > 0 ? unique.join(" \xB7 ") : null;
}
function boardUrl7(slug) {
  return `https://${RIPPLING_HOST}/${slug}`;
}
async function verifySlugExists6(slug) {
  try {
    const res = await fetch(boardUrl7(slug), {
      method: "HEAD",
      redirect: "manual"
    });
    if (res.status === 404) return false;
    if (res.status >= 200 && res.status < 400) return true;
    return null;
  } catch {
    return null;
  }
}
var ripplingAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["rippling", "join-the-hipcamp-team"],
  vendor: "rippling",
  displayName: "Rippling",
  parseUrl: parseRipplingUrl,
  fetchJobs: fetchJobs7,
  boardUrl: boardUrl7,
  verifySlugExists: verifySlugExists6
};

// src/ats/http-helpers.ts
var DEFAULT_FETCH_TIMEOUT_MS = 15e3;
function message(e) {
  return e instanceof Error ? e.message : String(e);
}
async function vendorFetch(vendor, url, init) {
  let parsed;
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
  let res;
  try {
    res = await fetch(parsed.href, {
      ...rest,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw new AtsFetchError(`network error fetching ${vendor} ${label}: ${message(e)}`, vendor);
  }
  if (res.status >= 300 && res.status < 400) {
    if (returnRedirects) return res;
    throw new AtsFetchError(`${vendor} redirected ${label} (${res.status})`, vendor);
  }
  if (!res.ok) {
    const status = isDeadSlugStatus(res.status) ? deadOn404 && (res.status === 404 || res.status === 410) ? res.status : void 0 : res.status;
    throw new AtsFetchError(`${vendor} responded ${res.status} for ${label}`, vendor, status);
  }
  return res;
}
async function vendorJson(vendor, url, init) {
  const res = await vendorFetch(vendor, url, {
    ...init,
    headers: { accept: "application/json", ...init.headers }
  });
  return readVendorJson(res, vendor);
}
async function vendorText(vendor, url, init) {
  const res = await vendorFetch(vendor, url, init);
  try {
    return await res.text();
  } catch (e) {
    throw new AtsFetchError(`${vendor}: could not read ${init.label}: ${message(e)}`, vendor);
  }
}
function isRedirect(res) {
  return res.status >= 300 && res.status < 400;
}
function redirectsTo(res, hosts) {
  const loc = res.headers.get("location");
  if (!loc) return false;
  try {
    const u = new URL(loc, res.url || "https://invalid.example/");
    return u.protocol === "https:" && hosts.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}
var sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
function str(v) {
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}
function idOf(v) {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  return "";
}
function httpsUrl(v, hostOk) {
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
function dateOf(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return new Date(v < 1e12 ? v * 1e3 : v);
  }
  if (typeof v === "string" && v.trim()) {
    const t = v.trim();
    if (/^\d{10,13}$/.test(t)) return dateOf(Number(t));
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
function place(...parts) {
  const out = [];
  for (const p of parts) {
    const s = str(p);
    if (s && !out.some((o) => o.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.join(", ");
}
function joinLocations(locs) {
  const out = [];
  for (const l of locs) {
    const s = str(l);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.length ? out.join(" \xB7 ") : null;
}
var NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  semi: ";",
  comma: ",",
  lpar: "(",
  rpar: ")",
  colon: ":",
  period: ".",
  excl: "!",
  quest: "?",
  sol: "/",
  bsol: "\\",
  num: "#",
  percnt: "%",
  dollar: "$",
  plus: "+",
  equals: "=",
  lowbar: "_",
  hyphen: "-",
  dash: "-",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  hellip: "\u2026",
  bull: "\u2022",
  middot: "\xB7",
  copy: "\xA9",
  reg: "\xAE",
  trade: "\u2122",
  euro: "\u20AC",
  pound: "\xA3",
  yen: "\xA5",
  deg: "\xB0",
  times: "\xD7",
  laquo: "\xAB",
  raquo: "\xBB",
  lsqb: "[",
  rsqb: "]",
  lcub: "{",
  rcub: "}",
  ast: "*",
  commat: "@",
  Tab: "	",
  NewLine: "\n",
  vert: "|",
  grave: "`",
  Hat: "^",
  tilde: "~",
  eacute: "\xE9",
  egrave: "\xE8",
  aacute: "\xE1",
  agrave: "\xE0",
  oacute: "\xF3",
  uacute: "\xFA",
  iacute: "\xED",
  ntilde: "\xF1",
  ccedil: "\xE7",
  uuml: "\xFC",
  ouml: "\xF6",
  auml: "\xE4",
  szlig: "\xDF"
};
function decodeEntities(s) {
  if (!s || !s.includes("&")) return s ?? "";
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/gi, (whole, ref) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 1114111 || code >= 55296 && code <= 57343) {
        return whole;
      }
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[ref] ?? NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}
function htmlText(html) {
  if (typeof html !== "string" || !html) return "";
  return stripJdHtml(decodeEntities(html));
}
function inlineText(html) {
  return str(htmlText(html).replace(/\n+/g, " "));
}
function findJobPosting(node, depth = 0) {
  if (depth > 6 || !node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findJobPosting(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const o = node;
  const type = o["@type"];
  if (type === "JobPosting" || Array.isArray(type) && type.includes("JobPosting")) return o;
  return o["@graph"] ? findJobPosting(o["@graph"], depth + 1) : null;
}
function jsonLdJobDescription(html) {
  if (typeof html !== "string") return "";
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi;
  for (const m of html.matchAll(re)) {
    let parsed;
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
      }
    }
    const text = htmlText(d);
    if (text) return text;
  }
  return "";
}

// src/ats/teamtailor.ts
var HOST_SUFFIX = ".teamtailor.com";
var LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
var RESERVED = /* @__PURE__ */ new Set(["www", "app", "api", "support", "status", "docs", "blog", "help"]);
var PAGE_SIZE3 = 100;
var TEAMTAILOR_HOME = /* @__PURE__ */ new Set(["teamtailor.com", "www.teamtailor.com"]);
var MAX_PAGES4 = 5;
var MAX_ROLES = 300;
var FETCH_TIMEOUT_MS = 15e3;
function hostFor(slug) {
  const labels = slug.toLowerCase().split(".");
  if (labels.length < 1 || labels.length > 2) return null;
  if (!labels.every((l) => LABEL_RE.test(l))) return null;
  if (RESERVED.has(labels[0])) return null;
  return `${labels.join(".")}${HOST_SUFFIX}`;
}
function parseUrl6(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(HOST_SUFFIX)) return null;
  const slug = host.slice(0, -HOST_SUFFIX.length);
  if (!hostFor(slug)) return null;
  const m = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/(\d+)/i);
  return { slug, jobId: m ? m[1] : null };
}
function boardUrl8(slug) {
  const host = hostFor(slug);
  return host ? `https://${host}/jobs` : `https://${slug}${HOST_SUFFIX}/jobs`;
}
function unwrap(inner) {
  const cdata = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return (cdata ? cdata[1] : inner).trim();
}
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? unwrap(m[1]) : "";
}
function textTag(block, name) {
  return stripJdHtml(tag(block, name));
}
function httpsOrNull(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
function parseTeamtailorFeed(xml) {
  const items = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) ?? [];
  const roles = [];
  for (const item of items) {
    const title = textTag(item, "title");
    const link = httpsOrNull(stripJdHtml(tag(item, "link")));
    if (!title || !link) continue;
    const idMatch = link.match(/\/jobs\/(\d+)/);
    const externalRoleId = idMatch?.[1] ?? (textTag(item, "guid") || link);
    const places = [];
    for (const [, loc] of item.matchAll(/<tt:location\b[^>]*>([\s\S]*?)<\/tt:location>/gi)) {
      const place2 = [textTag(loc, "tt:city"), textTag(loc, "tt:country")].filter(Boolean).join(", ");
      if (place2 && !places.includes(place2)) places.push(place2);
    }
    const remote = ["fully", "temporary"].includes(textTag(item, "remoteStatus").toLowerCase());
    if (remote && !places.some((p) => /\bremote\b/i.test(p))) places.push("Remote");
    const pub = Date.parse(textTag(item, "pubDate"));
    const department = textTag(item, "tt:department");
    roles.push({
      externalRoleId,
      title,
      location: places.length ? places.join(" \xB7 ") : null,
      departments: department ? [department] : [],
      absoluteUrl: link,
      jdText: stripJdHtml(tag(item, "description")),
      postedAt: Number.isNaN(pub) ? null : new Date(pub)
    });
  }
  return roles;
}
async function fetchJobs8(slug) {
  const host = hostFor(slug);
  if (!host) throw new AtsFetchError(`teamtailor slug malformed: ${slug}`, "teamtailor");
  const feed = `https://${host}/jobs.rss`;
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 0; page < MAX_PAGES4; page++) {
    const url = page === 0 ? feed : `${feed}?offset=${page * PAGE_SIZE3}`;
    let res;
    try {
      res = await fetch(url, {
        headers: { accept: "application/rss+xml, application/xml, text/xml" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
    } catch (e) {
      throw new AtsFetchError(
        `network error fetching teamtailor ${slug}: ${e instanceof Error ? e.message : String(e)}`,
        "teamtailor"
      );
    }
    if (page === 0 && (res.status === 404 || isRedirect(res) && redirectsTo(res, TEAMTAILOR_HOME))) {
      throw new AtsFetchError(`teamtailor board not found: ${slug}`, "teamtailor", 404);
    }
    if (isRedirect(res)) {
      throw new AtsFetchError(`teamtailor redirected ${slug} (${res.status})`, "teamtailor");
    }
    if (!res.ok) {
      throw new AtsFetchError(
        `teamtailor responded ${res.status} for ${slug}`,
        "teamtailor",
        isDeadSlugStatus(res.status) ? void 0 : res.status
      );
    }
    const xml = await res.text();
    if (!/<channel\b/i.test(xml)) {
      throw new AtsFetchError(`teamtailor returned a non-RSS page for ${slug}`, "teamtailor", res.status);
    }
    const itemCount = (xml.match(/<item\b/gi) ?? []).length;
    let added = 0;
    for (const role of parseTeamtailorFeed(xml)) {
      if (seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (itemCount < PAGE_SIZE3 || added === 0 || roles.length >= MAX_ROLES) break;
  }
  return roles.slice(0, MAX_ROLES);
}
async function verifySlugExists7(slug) {
  const host = hostFor(slug);
  if (!host) return false;
  try {
    const res = await fetch(`https://${host}/jobs.rss`, { method: "HEAD", redirect: "manual" });
    if (res.status === 404) return false;
    if (res.ok) return true;
    return null;
  } catch {
    return null;
  }
}
var teamtailorAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["templafy", "podimo"],
  vendor: "teamtailor",
  displayName: "Teamtailor",
  parseUrl: parseUrl6,
  fetchJobs: fetchJobs8,
  boardUrl: boardUrl8,
  verifySlugExists: verifySlugExists7
};

// src/ats/breezy.ts
var HOST_SUFFIX2 = ".breezy.hr";
var TENANT_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
var RESERVED2 = /* @__PURE__ */ new Set(["www", "app", "api", "help", "developer", "marketplace", "support"]);
var MAX_ROLES2 = 300;
var BREEZY_HOME = /* @__PURE__ */ new Set(["breezy.hr", "www.breezy.hr"]);
var FETCH_TIMEOUT_MS2 = 15e3;
function validTenant(slug) {
  return TENANT_RE.test(slug) && !RESERVED2.has(slug);
}
function parseUrl7(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(HOST_SUFFIX2)) return null;
  const slug = host.slice(0, -HOST_SUFFIX2.length);
  if (!validTenant(slug)) return null;
  const m = url.pathname.match(/^\/p\/([a-z0-9]+)(?:-|$)/i);
  return { slug, jobId: m ? m[1] : null };
}
function boardUrl9(slug) {
  return `https://${slug}${HOST_SUFFIX2}`;
}
function nameOf(v) {
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object" && typeof v.name === "string") {
    return v.name.trim();
  }
  return "";
}
function locationOf(loc) {
  if (!loc) return null;
  const country = nameOf(loc.country);
  let place2 = nameOf(loc.name);
  if (!place2) {
    place2 = [nameOf(loc.city), nameOf(loc.state), country].filter(Boolean).join(", ");
  } else if (country && !place2.toLowerCase().includes(country.toLowerCase())) {
    place2 = `${place2}, ${country}`;
  }
  if (loc.is_remote && !/\bremote\b/i.test(place2)) place2 = place2 ? `${place2} \xB7 Remote` : "Remote";
  return place2 || null;
}
function parseBreezyPositions(data, slug) {
  if (!Array.isArray(data)) {
    throw new AtsFetchError(`breezy returned a non-array body for ${slug}`, "breezy");
  }
  const roles = [];
  for (const raw of data) {
    if (!raw?.name) continue;
    let absoluteUrl = null;
    try {
      const u = new URL(raw.url ?? "");
      if (u.protocol === "https:") absoluteUrl = u.href;
    } catch {
    }
    if (!absoluteUrl) continue;
    const externalRoleId = raw.id?.trim() || parseUrl7(absoluteUrl)?.jobId || absoluteUrl;
    const posted = raw.published_date ? Date.parse(raw.published_date) : NaN;
    const department = nameOf(raw.department);
    const salary = typeof raw.salary === "string" ? raw.salary.trim() : "";
    roles.push({
      externalRoleId,
      title: raw.name.trim(),
      location: locationOf(raw.location),
      departments: department ? [department] : [],
      absoluteUrl,
      jdText: stripJdHtml(raw.description ?? ""),
      postedAt: Number.isNaN(posted) ? null : new Date(posted),
      compensation: salary || null
    });
    if (roles.length >= MAX_ROLES2) break;
  }
  return roles;
}
async function fetchJobs9(slug) {
  if (!validTenant(slug)) throw new AtsFetchError(`breezy slug malformed: ${slug}`, "breezy");
  let res;
  try {
    res = await fetch(`${boardUrl9(slug)}/json?verbose=true`, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS2)
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching breezy ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "breezy"
    );
  }
  if (res.status === 404 || isRedirect(res) && redirectsTo(res, BREEZY_HOME)) {
    throw new AtsFetchError(`breezy board not found: ${slug}`, "breezy", 404);
  }
  if (isRedirect(res)) {
    throw new AtsFetchError(`breezy redirected ${slug} (${res.status})`, "breezy");
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `breezy responded ${res.status} for ${slug}`,
      "breezy",
      isDeadSlugStatus(res.status) ? void 0 : res.status
    );
  }
  return parseBreezyPositions(await readVendorJson(res, "breezy"), slug);
}
async function verifySlugExists8(slug) {
  if (!validTenant(slug)) return false;
  try {
    const res = await fetch(`${boardUrl9(slug)}/json`, { method: "HEAD", redirect: "manual" });
    if (res.status === 404) return false;
    if (res.ok) return true;
    return null;
  } catch {
    return null;
  }
}
var breezyAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["new-incentives", "amazingtalker"],
  vendor: "breezy",
  displayName: "Breezy HR",
  parseUrl: parseUrl7,
  fetchJobs: fetchJobs9,
  boardUrl: boardUrl9,
  verifySlugExists: verifySlugExists8
};

// src/ats/oraclecloud.ts
var HOST_RE = /^[a-z0-9-]+\.fa\.(?:[a-z0-9-]+\.)?(?:ocs\.)?oraclecloud(?:[1-9][0-9]?)?\.com$/;
var SITE_RE = /^[A-Za-z0-9_]{1,40}$/;
var ID_RE = /^\d{1,20}$/;
var PAGE_SIZE4 = 100;
var MAX_PAGES5 = 4;
var MAX_ROLES3 = 300;
var FETCH_TIMEOUT_MS3 = 15e3;
var DETAIL_TIMEOUT_MS = 6e3;
function decodeOracleSlug(slug) {
  const [host, site, ...rest] = slug.split("|");
  if (rest.length > 0 || !host || !site) return null;
  if (!HOST_RE.test(host) || !SITE_RE.test(site)) return null;
  return { host, site };
}
function siteBase(s) {
  return `https://${s.host}/hcmUI/CandidateExperience/en/sites/${s.site}`;
}
function parseUrl8(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!HOST_RE.test(host)) return null;
  const m = url.pathname.match(/\/hcmUI\/CandidateExperience\/[A-Za-z-]+\/sites\/([^/?#]+)(\/.*)?$/i);
  if (!m || !SITE_RE.test(m[1])) return null;
  const rest = m[2] ?? "";
  const job = rest.match(/^\/(?:job|requisitions\/preview)\/(\d+)/);
  return { slug: `${host}|${m[1]}`, jobId: job ? job[1] : null };
}
function boardUrl10(slug) {
  const s = decodeOracleSlug(slug);
  if (!s) return `https://${slug.split("|")[0]}`;
  return `${siteBase(s)}/requisitions`;
}
function locationOf2(r) {
  const places = [];
  const primary = (r.PrimaryLocation ?? "").trim();
  if (primary) places.push(primary);
  for (const l of r.secondaryLocations ?? []) {
    const n = (l?.Name ?? "").trim();
    if (n && !places.includes(n)) places.push(n);
  }
  let place2 = places.slice(0, 3).join("; ");
  if (places.length > 3) place2 = `${place2} +${places.length - 3} more`;
  const code = (r.WorkplaceTypeCode ?? r.WorkplaceType ?? "").toUpperCase();
  if (code.includes("REMOTE") && !/\bremote\b/i.test(place2)) place2 = place2 ? `${place2} \xB7 Remote` : "Remote";
  if (code.includes("HYBRID") && !/\bhybrid\b/i.test(place2)) place2 = place2 ? `${place2} \xB7 Hybrid` : "Hybrid";
  return place2 || null;
}
function parseOracleRequisitions(body, slug) {
  const s = decodeOracleSlug(slug);
  const items = body?.items;
  if (!s || !Array.isArray(items)) {
    throw new AtsFetchError(`oraclecloud returned an unexpected body for ${slug}`, "oraclecloud");
  }
  const first = items[0];
  const list = Array.isArray(first?.requisitionList) ? first.requisitionList : [];
  const roles = [];
  for (const r of list) {
    const id = r?.Id != null ? String(r.Id) : "";
    if (!ID_RE.test(id) || !r.Title?.trim()) continue;
    const posted = r.PostedDate ? Date.parse(r.PostedDate) : NaN;
    const family = typeof r.JobFamily === "string" ? r.JobFamily.trim() : "";
    roles.push({
      externalRoleId: id,
      title: r.Title.trim(),
      location: locationOf2(r),
      departments: family ? [family] : [],
      absoluteUrl: `${siteBase(s)}/job/${id}`,
      // The list has only a short summary; fetchRoleDetail fills the JD
      // for the roles that get scored.
      jdText: "",
      postedAt: Number.isNaN(posted) ? null : new Date(posted)
    });
  }
  return {
    roles,
    total: typeof first?.TotalJobsCount === "number" ? first.TotalJobsCount : null,
    pageSize: list.length
  };
}
function listUrl(s, offset) {
  const finder = `findReqs;siteNumber=${s.site},limit=${PAGE_SIZE4},offset=${offset},sortBy=POSTING_DATES_DESC`;
  return `https://${s.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=${finder}`;
}
async function fetchPage(s, slug, offset) {
  let res;
  try {
    res = await fetch(listUrl(s, offset), {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS3)
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching oraclecloud ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "oraclecloud"
    );
  }
  if (res.status === 404 || res.status >= 300 && res.status < 400) {
    throw new AtsFetchError(`oraclecloud site not found: ${slug}`, "oraclecloud", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(`oraclecloud responded ${res.status} for ${slug}`, "oraclecloud", res.status);
  }
  return readVendorJson(res, "oraclecloud");
}
async function fetchJobs10(slug) {
  const s = decodeOracleSlug(slug);
  if (!s) throw new AtsFetchError(`oraclecloud slug malformed: ${slug}`, "oraclecloud");
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let offset = 0;
  for (let page = 0; page < MAX_PAGES5 && roles.length < MAX_ROLES3; page++) {
    let parsed;
    try {
      parsed = parseOracleRequisitions(await fetchPage(s, slug, offset), slug);
    } catch (e) {
      if (page > 0 && roles.length > 0) break;
      throw e;
    }
    for (const r of parsed.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      if (roles.length >= MAX_ROLES3) break;
    }
    if (parsed.pageSize === 0) break;
    offset += parsed.pageSize;
    if (parsed.total != null && offset >= parsed.total) break;
  }
  return roles;
}
function oracleDetailText(body) {
  const item = body?.items?.[0];
  if (!item) return "";
  return [item.ExternalDescriptionStr, item.ExternalResponsibilitiesStr, item.ExternalQualificationsStr].map((part) => stripJdHtml(part ?? "")).filter(Boolean).join("\n\n");
}
async function fetchRoleDetail2(absoluteUrl) {
  const parsed = parseUrl8(absoluteUrl);
  if (!parsed?.jobId) return null;
  const s = decodeOracleSlug(parsed.slug);
  if (!s) return null;
  const finder = `ById;Id=%22${parsed.jobId}%22,siteNumber=${s.site}`;
  const url = `https://${s.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=${finder}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS)
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let body;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  const jdText = oracleDetailText(body);
  return jdText ? { jdText } : null;
}
var oraclecloudAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  // Both JPMorgan sites for now; swap one for another tenant once we track one.
  checkBoards: ["jpmc.fa.oraclecloud.com|CX_1002", "jpmc.fa.oraclecloud.com|CX_1001"],
  vendor: "oraclecloud",
  displayName: "Oracle Recruiting",
  parseUrl: parseUrl8,
  fetchJobs: fetchJobs10,
  boardUrl: boardUrl10,
  fetchRoleDetail: fetchRoleDetail2
};

// src/ats/eightfold.ts
var HOST_SUFFIX3 = ".eightfold.ai";
var TENANT_RE2 = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
var DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
var RESERVED3 = /* @__PURE__ */ new Set(["www", "app", "api", "help", "docs", "support", "status", "blog"]);
var PAGE_SIZE5 = 10;
var MAX_ROLES4 = 150;
var PAGE_GAP_MS = 300;
var FETCH_TIMEOUT_MS4 = 1e4;
var DETAIL_TIMEOUT_MS2 = 6e3;
function validTenant2(t) {
  return TENANT_RE2.test(t) && !RESERVED3.has(t);
}
function decodeEightfoldSlug(slug) {
  const [tenant, domainRaw, ...rest] = slug.split("|");
  if (rest.length > 0 || !tenant || !validTenant2(tenant)) return null;
  const domain = domainRaw ?? `${tenant}.com`;
  if (!DOMAIN_RE.test(domain)) return null;
  return { tenant, domain };
}
function origin2(tenant) {
  return `https://${tenant}${HOST_SUFFIX3}`;
}
function parseUrl9(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(HOST_SUFFIX3)) return null;
  const tenant = host.slice(0, -HOST_SUFFIX3.length);
  if (!validTenant2(tenant)) return null;
  const domainParam = url.searchParams.get("domain")?.trim().toLowerCase() || null;
  if (domainParam && !DOMAIN_RE.test(domainParam)) return null;
  const slug = domainParam && domainParam !== `${tenant}.com` ? `${tenant}|${domainParam}` : tenant;
  const pathJob = url.pathname.match(/^\/careers\/job\/(\d+)/);
  const pid = url.searchParams.get("pid");
  const jobId = pathJob ? pathJob[1] : pid && /^\d+$/.test(pid) ? pid : null;
  return { slug, jobId };
}
function boardUrl11(slug) {
  const s = decodeEightfoldSlug(slug);
  if (!s) return `https://${slug.split("|")[0]}${HOST_SUFFIX3}/careers`;
  return `${origin2(s.tenant)}/careers?domain=${encodeURIComponent(s.domain)}`;
}
function postingUrl(s, id) {
  return `${origin2(s.tenant)}/careers/job/${id}?domain=${encodeURIComponent(s.domain)}`;
}
function locationOf3(p) {
  const list = Array.isArray(p.locations) ? p.locations.filter((l) => typeof l === "string" && l.trim() !== "") : [];
  let place2 = list.length > 0 ? list.slice(0, 3).join("; ") : (p.location ?? "").trim();
  if (list.length > 3) place2 = `${place2} +${list.length - 3} more`;
  const option = (p.workLocationOption ?? "").toLowerCase();
  if (option === "remote" && !/\bremote\b/i.test(place2)) place2 = place2 ? `${place2} \xB7 Remote` : "Remote";
  if (option === "hybrid" && !/\bhybrid\b/i.test(place2)) place2 = place2 ? `${place2} \xB7 Hybrid` : "Hybrid";
  return place2 || null;
}
function parseEightfoldPositions(body, slug) {
  const s = decodeEightfoldSlug(slug);
  const data = body?.data;
  if (!s || !data || !Array.isArray(data.positions)) {
    throw new AtsFetchError(`eightfold returned an unexpected body for ${slug}`, "eightfold");
  }
  const roles = [];
  for (const p of data.positions) {
    const id = p?.id != null ? String(p.id) : "";
    if (!/^\d+$/.test(id) || !p.name?.trim()) continue;
    const ts = typeof p.postedTs === "number" ? p.postedTs : p.creationTs;
    const department = typeof p.department === "string" ? p.department.trim() : "";
    roles.push({
      externalRoleId: id,
      title: p.name.trim(),
      location: locationOf3(p),
      departments: department ? [department] : [],
      absoluteUrl: postingUrl(s, id),
      // The list carries no JD; fetchRoleDetail fills it for scored roles.
      jdText: "",
      postedAt: typeof ts === "number" && ts > 0 ? new Date(ts * 1e3) : null
    });
  }
  return {
    roles,
    count: typeof data.count === "number" ? data.count : null,
    pageSize: data.positions.length
  };
}
var sleep3 = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchPage2(s, slug, start) {
  const url = `${origin2(s.tenant)}/api/pcsx/search?domain=${encodeURIComponent(s.domain)}&start=${start}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS4)
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching eightfold ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "eightfold"
    );
  }
  if (res.status === 404 || res.status >= 300 && res.status < 400) {
    throw new AtsFetchError(`eightfold board not found: ${slug}`, "eightfold", 404);
  }
  if (!res.ok) {
    throw new AtsFetchError(`eightfold responded ${res.status} for ${slug}`, "eightfold", res.status);
  }
  return readVendorJson(res, "eightfold");
}
async function fetchJobs11(slug) {
  const s = decodeEightfoldSlug(slug);
  if (!s) throw new AtsFetchError(`eightfold slug malformed: ${slug}`, "eightfold");
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let start = 0;
  while (roles.length < MAX_ROLES4) {
    if (start > 0) await sleep3(PAGE_GAP_MS);
    let page;
    try {
      page = parseEightfoldPositions(await fetchPage2(s, slug, start), slug);
    } catch (e) {
      if (start > 0 && roles.length > 0) break;
      throw e;
    }
    for (const r of page.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      if (roles.length >= MAX_ROLES4) break;
    }
    start += page.pageSize || PAGE_SIZE5;
    if (page.pageSize === 0) break;
    if (page.count != null && start >= page.count) break;
  }
  return roles;
}
async function fetchRoleDetail3(absoluteUrl) {
  const parsed = parseUrl9(absoluteUrl);
  if (!parsed?.jobId) return null;
  const s = decodeEightfoldSlug(parsed.slug);
  if (!s) return null;
  const url = `${origin2(s.tenant)}/api/pcsx/position_details?position_id=${parsed.jobId}&domain=${encodeURIComponent(s.domain)}&hl=en`;
  let res;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS2)
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let data;
  try {
    data = await res.json();
  } catch {
    return null;
  }
  const jdText = stripJdHtml(data.data?.jobDescription ?? "");
  return jdText ? { jdText } : null;
}
var eightfoldAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["microsoft", "morganstanley"],
  vendor: "eightfold",
  displayName: "Eightfold",
  parseUrl: parseUrl9,
  fetchJobs: fetchJobs11,
  boardUrl: boardUrl11,
  fetchRoleDetail: fetchRoleDetail3
};

// src/ats/collage.ts
var VENDOR = "collage";
var SITE_HOST = "secure.collage.co";
var API = "https://api.collage.co/v1/positions/";
var SITE_RE2 = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
var MAX_ROLES5 = 300;
function parseUrl10(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== SITE_HOST) return null;
  const m = url.pathname.match(/^\/jobs\/([^/]+)(?:\/([^/]+))?\/?$/);
  if (!m || !SITE_RE2.test(m[1])) return null;
  return { slug: m[1], jobId: m[2] && /^[A-Za-z0-9_-]+$/.test(m[2]) ? m[2] : null };
}
function boardUrl12(slug) {
  return `https://${SITE_HOST}/jobs/${encodeURIComponent(slug)}`;
}
function parseCollagePositions(json) {
  const rows = Array.isArray(json) ? json : json && typeof json === "object" ? json.positions : null;
  if (!Array.isArray(rows)) {
    throw new AtsFetchError("collage: response has no positions array", VENDOR);
  }
  const roles = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const title = str(r.title);
    const link = httpsUrl(r.hostedUrl) ?? httpsUrl(r.url) ?? httpsUrl(r.applyUrl);
    if (!title || !link) continue;
    const locs = Array.isArray(r.location) ? r.location.map(str) : [str(r.location)];
    const department = str(r.department);
    const extras = [
      str(r.commitment) && `Commitment: ${str(r.commitment)}`,
      str(r.employmentType) && `Employment type: ${str(r.employmentType)}`
    ].filter(Boolean);
    const jd = typeof r.descriptionPlain === "string" ? r.descriptionPlain.trim() : "";
    roles.push({
      externalRoleId: idOf(r.id) || link,
      title,
      location: joinLocations(locs),
      departments: department ? [department] : [],
      absoluteUrl: link,
      jdText: [jd, extras.join("\n")].filter(Boolean).join("\n\n"),
      postedAt: dateOf(r.createdDate ?? r.createdAt ?? r.publishedAt)
    });
  }
  return roles;
}
async function fetchJobs12(slug) {
  if (!SITE_RE2.test(slug)) throw new AtsFetchError(`collage site malformed: ${slug}`, VENDOR);
  const json = await vendorJson(VENDOR, `${API}${encodeURIComponent(slug)}`, { label: slug });
  const roles = parseCollagePositions(json);
  return roles.length > MAX_ROLES5 ? markTruncated(roles.slice(0, MAX_ROLES5)) : roles;
}
var collageAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["collage", "toolbx"],
  vendor: VENDOR,
  displayName: "Collage",
  parseUrl: parseUrl10,
  fetchJobs: fetchJobs12,
  boardUrl: boardUrl12
};

// src/ats/careerpuck.ts
var VENDOR2 = "careerpuck";
var APP_HOST = "app.careerpuck.com";
var API2 = "https://api.careerpuck.com/v1/public/job-boards/";
var PERMALINK_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
var MAX_ROLES6 = 300;
function parseUrl11(raw) {
  let url;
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
function boardUrl13(slug) {
  return `https://${APP_HOST}/job-board/${encodeURIComponent(slug)}`;
}
function parseCareerPuckBoard(json) {
  const jobs = json && typeof json === "object" ? json.jobs : null;
  if (!Array.isArray(jobs)) throw new AtsFetchError("careerpuck: response has no jobs array", VENDOR2);
  const roles = [];
  for (const j of jobs) {
    if (!j || typeof j !== "object") continue;
    if (str(j.status).toLowerCase() !== "public") continue;
    const title = str(j.title);
    const link = httpsUrl(j.publicUrl, (h) => h === APP_HOST) ?? httpsUrl(j.applyUrl);
    if (!title || !link) continue;
    const workplace = str(j.workplaceType).toLowerCase();
    let location = str(j.location) || null;
    if (workplace === "remote" && !/\bremote\b/i.test(location ?? "")) {
      location = location ? `${location} \xB7 Remote` : "Remote";
    }
    roles.push({
      externalRoleId: idOf(j.id) || str(j.requisitionId) || link,
      title,
      location,
      departments: str(j.department) ? [str(j.department)] : [],
      absoluteUrl: link,
      jdText: htmlText(j.content),
      postedAt: dateOf(j.postedAt)
    });
  }
  return roles;
}
async function fetchJobs13(slug) {
  if (!PERMALINK_RE.test(slug)) throw new AtsFetchError(`careerpuck permalink malformed: ${slug}`, VENDOR2);
  const json = await vendorJson(VENDOR2, `${API2}${encodeURIComponent(slug)}`, { label: slug });
  const roles = parseCareerPuckBoard(json);
  return roles.length > MAX_ROLES6 ? markTruncated(roles.slice(0, MAX_ROLES6)) : roles;
}
var careerpuckAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["avalara", "lyft"],
  vendor: VENDOR2,
  displayName: "CareerPuck",
  parseUrl: parseUrl11,
  fetchJobs: fetchJobs13,
  boardUrl: boardUrl13
};

// src/ats/polymer.ts
var VENDOR3 = "polymer";
var BOARD_HOST = "jobs.polymer.co";
var SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var MAX_PAGES6 = 20;
var MAX_ROLES7 = 300;
var PAGE_DELAY_MS = 200;
function parseUrl12(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== BOARD_HOST) return null;
  const [slug, jobId] = url.pathname.split("/").filter(Boolean);
  if (!slug || !SLUG_RE.test(slug.toLowerCase())) return null;
  return { slug: slug.toLowerCase(), jobId: jobId && /^\d+$/.test(jobId) ? jobId : null };
}
function boardUrl14(slug) {
  return `https://${BOARD_HOST}/${slug}`;
}
function parsePolymerPage(slug, json) {
  const page = json && typeof json === "object" ? json : {};
  if (!Array.isArray(page.items)) throw new AtsFetchError("polymer: response has no items array", VENDOR3);
  const roles = [];
  for (const r of page.items) {
    if (!r || typeof r !== "object") continue;
    const id = idOf(r.id);
    const title = str(r.title);
    if (!id || !title) continue;
    const link = httpsUrl(r.job_post_url, (h) => h === BOARD_HOST) ?? `https://${BOARD_HOST}/${slug}/${encodeURIComponent(id)}`;
    const where = str(r.display_location) || place(r.city, r.state_region, r.country);
    const remote = str(r.remoteness_pretty);
    const location = [where, remote && !where.toLowerCase().includes(remote.toLowerCase()) ? remote : ""].filter(Boolean).join(" \xB7 ") || null;
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: link,
      jdText: "",
      postedAt: dateOf(r.published_at) ?? dateOf(r.published_at_timestamp)
    });
  }
  return { roles, rows: page.items.length, isLast: page.meta?.is_last === true };
}
async function fetchJobs14(slug) {
  if (!SLUG_RE.test(slug)) throw new AtsFetchError(`polymer slug malformed: ${slug}`, VENDOR3);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES6; page++) {
    if (page > 1) await sleep2(PAGE_DELAY_MS);
    const json = await vendorJson(
      VENDOR3,
      `https://api.polymer.co/v1/hire/organizations/${slug}/jobs?page=${page}`,
      { label: `${slug} page ${page}` }
    );
    const { roles: batch, rows, isLast } = parsePolymerPage(slug, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    if (rows === 0 || added === 0 || isLast) return roles.slice(0, MAX_ROLES7);
    if (roles.length >= MAX_ROLES7) return markTruncated(roles.slice(0, MAX_ROLES7));
  }
  return markTruncated(roles.slice(0, MAX_ROLES7));
}
var polymerAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["rune", "practice"],
  vendor: VENDOR3,
  displayName: "Polymer",
  parseUrl: parseUrl12,
  fetchJobs: fetchJobs14,
  boardUrl: boardUrl14
};

// src/ats/dover.ts
var VENDOR4 = "dover";
var HOST = "app.dover.com";
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var SLUG_RE2 = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
var COMPANY_RE = /^(?:[A-Za-z0-9_~-]|%[0-9A-Fa-f]{2})(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2}){0,149}$/;
var RESERVED4 = /* @__PURE__ */ new Set(["api", "apply", "jobs", "login", "signup", "app", "static", "next"]);
var PAGE_SIZE6 = 300;
var MAX_PAGES7 = 2;
var MAX_ROLES8 = 300;
function readSlug(slug) {
  const parts = slug.split("/");
  if (parts.length === 2) {
    const [company, board] = parts;
    if (!COMPANY_RE.test(company) || RESERVED4.has(company.toLowerCase()) || !UUID_RE.test(board)) return null;
    return { company, board: board.toLowerCase() };
  }
  if (parts.length === 1 && SLUG_RE2.test(parts[0])) return { slug: parts[0] };
  return null;
}
function parseUrl13(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST) return null;
  const [a, b, c] = url.pathname.split("/").filter(Boolean);
  let slug = null;
  if (a && b === "careers" && c) slug = `${a}/${c.toLowerCase()}`;
  else if (a === "jobs" && b) slug = b;
  if (!slug || !readSlug(slug)) return null;
  return { slug, jobId: null };
}
function boardUrl15(slug) {
  const b = readSlug(slug);
  if (b && "board" in b) return `https://${HOST}/${b.company}/careers/${b.board}`;
  return `https://${HOST}/jobs/${encodeURIComponent(slug)}`;
}
function formatLocation5(loc) {
  const option = loc.location_option && typeof loc.location_option === "object" ? loc.location_option : {};
  const where = str(option.display_name) || str(loc.name);
  const type = str(loc.location_type).toUpperCase();
  if (type === "REMOTE") return where ? `Remote (${where})` : "Remote";
  if (type === "HYBRID") return where ? `${where} (Hybrid)` : "Hybrid";
  return where;
}
function parseDoverPage(json, companySegment) {
  const page = json && typeof json === "object" ? json : {};
  if (!Array.isArray(page.results)) throw new AtsFetchError("dover: response has no results array", VENDOR4);
  const roles = [];
  for (const j of page.results) {
    if (!j || typeof j !== "object") continue;
    if (j.is_published === false || j.is_sample === true) continue;
    const title = str(j.title);
    const id = typeof j.id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(j.id) ? j.id : "";
    if (!title || !id) continue;
    const locs = (Array.isArray(j.locations) ? [...j.locations] : []).filter(
      (l) => !!l && typeof l === "object"
    );
    locs.sort((x, y) => Number(Boolean(y.is_primary)) - Number(Boolean(x.is_primary)));
    let location = joinLocations(locs.map(formatLocation5));
    if (!location && str(j.workplace_type).toUpperCase() === "REMOTE") location = "Remote";
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: `https://${HOST}/apply/${companySegment}/${id}`,
      jdText: "",
      postedAt: null
    });
  }
  return { roles, rows: page.results.length, hasNext: typeof page.next === "string" && page.next !== "" };
}
async function fetchJobs15(slug) {
  const b = readSlug(slug);
  if (!b) throw new AtsFetchError(`dover slug malformed: ${slug}`, VENDOR4);
  let boardId;
  let company;
  if ("board" in b) {
    boardId = b.board;
    company = b.company;
  } else {
    const lookup = await vendorJson(
      VENDOR4,
      `https://${HOST}/api/v1/careers-page-slug/${encodeURIComponent(b.slug)}`,
      { label: `${b.slug} lookup` }
    );
    const id = typeof lookup?.id === "string" ? lookup.id.trim() : "";
    if (!UUID_RE.test(id)) throw new AtsFetchError(`dover: slug ${b.slug} did not resolve to a board`, VENDOR4);
    boardId = id.toLowerCase();
    company = str(lookup.name) || b.slug;
  }
  const companySegment = "board" in b ? company : encodeURIComponent(company);
  const roles = [];
  for (let page = 0; page < MAX_PAGES7; page++) {
    if (page > 0) await sleep2(200);
    const json = await vendorJson(
      VENDOR4,
      `https://${HOST}/api/v1/careers-page/${boardId}/jobs?limit=${PAGE_SIZE6}&offset=${page * PAGE_SIZE6}`,
      { label: `${slug} page ${page + 1}` }
    );
    const { roles: batch, rows, hasNext } = parseDoverPage(json, companySegment);
    roles.push(...batch);
    if (rows < PAGE_SIZE6 || !hasNext) return roles.slice(0, MAX_ROLES8);
    if (roles.length >= MAX_ROLES8) break;
  }
  return markTruncated(roles.slice(0, MAX_ROLES8));
}
var doverAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["dover", "mixrank"],
  vendor: VENDOR4,
  displayName: "Dover",
  parseUrl: parseUrl13,
  fetchJobs: fetchJobs15,
  boardUrl: boardUrl15
};

// src/ats/jibeapply.ts
var VENDOR5 = "jibeapply";
var SUFFIX = ".jibeapply.com";
var TENANT_RE3 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED5 = /* @__PURE__ */ new Set(["www", "api", "app", "static", "cdn", "docs", "support", "status"]);
var PAGE_SIZE7 = 100;
var MAX_PAGES8 = 3;
var MAX_ROLES9 = 300;
function validTenant3(t) {
  return TENANT_RE3.test(t) && !RESERVED5.has(t);
}
function parseUrl14(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(SUFFIX)) return null;
  const tenant = host.slice(0, -SUFFIX.length);
  if (!validTenant3(tenant)) return null;
  const m = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/([A-Za-z0-9_-]+)/i);
  return { slug: tenant, jobId: m ? m[1] : null };
}
function boardUrl16(slug) {
  return `https://${slug}${SUFFIX}/jobs`;
}
function parseJibePage(tenant, json) {
  const page = json && typeof json === "object" ? json : {};
  if (!Array.isArray(page.jobs)) throw new AtsFetchError("jibeapply: response has no jobs array", VENDOR5);
  const roles = [];
  for (const item of page.jobs) {
    if (!item || typeof item !== "object") continue;
    const d = item.data && typeof item.data === "object" ? item.data : item;
    const title = str(d.title);
    const slug = idOf(d.slug) || idOf(d.req_id);
    if (!title || !slug || !/^[A-Za-z0-9_-]{1,100}$/.test(slug)) continue;
    const location = str(d.full_location) || place(d.city, d.state, d.country);
    const category = Array.isArray(d.categories) ? d.categories.map((c) => str(c?.name ?? c)).filter(Boolean) : [];
    roles.push({
      externalRoleId: idOf(d.req_id) || slug,
      title,
      location: location || null,
      departments: category.slice(0, 3),
      absoluteUrl: `https://${tenant}${SUFFIX}/jobs/${slug}`,
      jdText: htmlText(d.description),
      postedAt: dateOf(d.posted_date ?? d.create_date)
    });
  }
  const total = typeof page.totalCount === "number" && Number.isFinite(page.totalCount) ? page.totalCount : null;
  return { roles, rows: page.jobs.length, total };
}
async function fetchJobs16(slug) {
  if (!validTenant3(slug)) throw new AtsFetchError(`jibeapply tenant malformed: ${slug}`, VENDOR5);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES8; page++) {
    if (page > 1) await sleep2(200);
    const json = await vendorJson(
      VENDOR5,
      `https://${slug}${SUFFIX}/api/jobs?limit=${PAGE_SIZE7}&page=${page}`,
      { label: `${slug} page ${page}` }
    );
    const { roles: batch, rows, total } = parseJibePage(slug, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    const done = rows < PAGE_SIZE7 || added === 0 || total !== null && roles.length >= total;
    if (done) return roles.slice(0, MAX_ROLES9);
  }
  return markTruncated(roles.slice(0, MAX_ROLES9));
}
var jibeapplyAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["mcdonalds", "eaton"],
  vendor: VENDOR5,
  displayName: "Jibe (iCIMS)",
  parseUrl: parseUrl14,
  fetchJobs: fetchJobs16,
  boardUrl: boardUrl16
};

// src/ats/notion.ts
var VENDOR6 = "notion";
var SUFFIX2 = ".notion.site";
var WS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var HEX_RE = /^[0-9a-f]{32}$/;
var ID_IN_PATH = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
var UUID_RE2 = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var CHUNK_LIMIT = 100;
var ROW_LIMIT = 200;
var MAX_ROLES10 = 300;
var MAX_DEPTH = 3;
var COLLECTION_TYPES = /* @__PURE__ */ new Set(["collection_view_page", "collection_view"]);
function hex(raw) {
  const h = raw.replace(/-/g, "").toLowerCase();
  return HEX_RE.test(h) ? h : null;
}
function uuid(h) {
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function readSlug2(slug) {
  const [ws, page, view, extra] = slug.split("/");
  if (extra !== void 0 || !ws || !WS_RE.test(ws) || !page || !HEX_RE.test(page)) return null;
  if (view !== void 0 && !HEX_RE.test(view)) return null;
  return { ws, pageHex: page, viewHex: view ?? null };
}
function parseUrl15(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(SUFFIX2)) return null;
  const ws = host.slice(0, -SUFFIX2.length);
  if (!WS_RE.test(ws) || ws === "www") return null;
  const ids = url.pathname.match(ID_IN_PATH);
  const pageHex = ids ? hex(ids[ids.length - 1]) : null;
  if (!pageHex) return null;
  const v = url.searchParams.get("v");
  const viewHex = v ? hex(v) : null;
  return { slug: viewHex ? `${ws}/${pageHex}/${viewHex}` : `${ws}/${pageHex}`, jobId: null };
}
function boardUrl17(slug) {
  const p = readSlug2(slug);
  if (!p) return `https://${slug}`;
  return `https://${p.ws}${SUFFIX2}/${p.pageHex}${p.viewHex ? `?v=${p.viewHex}` : ""}`;
}
function unwrap2(rec) {
  const v = rec && typeof rec === "object" ? rec.value : null;
  if (v && typeof v === "object") {
    const inner = v.value;
    if (inner && typeof inner === "object" && "role" in v) return inner;
    return v;
  }
  return null;
}
function richText(prop) {
  if (!Array.isArray(prop)) return "";
  return prop.map((seg) => Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "").join("").replace(/\s+/g, " ").trim();
}
function mentioned(prop) {
  if (!Array.isArray(prop)) return [];
  const ids = [];
  for (const seg of prop) {
    const ann = Array.isArray(seg) && Array.isArray(seg[1]) ? seg[1] : [];
    for (const a of ann) if (Array.isArray(a) && a[0] === "p" && typeof a[1] === "string") ids.push(a[1]);
  }
  return ids;
}
function toRole(block, ws, location) {
  if (!block || block.alive === false) return null;
  const title = richText(block.properties?.title);
  const id = typeof block.id === "string" && UUID_RE2.test(block.id) ? block.id.replace(/-/g, "") : null;
  if (!title || !id) return null;
  return {
    externalRoleId: id,
    title,
    location,
    departments: [],
    absoluteUrl: `https://${ws}${SUFFIX2}/${id}`,
    jdText: "",
    postedAt: dateOf(block.created_time)
  };
}
function parseNotionChunk(json, page) {
  const recordMap = json?.recordMap;
  const blocks2 = recordMap?.block;
  if (!blocks2 || typeof blocks2 !== "object") throw new AtsFetchError("notion: response has no recordMap.block", VENDOR6);
  const pageId = uuid(page.pageHex);
  const root = unwrap2(blocks2[pageId]);
  if (!root) throw new AtsFetchError(`notion: page ${page.pageHex} is not public or does not exist`, VENDOR6);
  const content = Array.isArray(root.content) ? root.content : [];
  const db = COLLECTION_TYPES.has(String(root.type)) ? root : content.map((id) => unwrap2(blocks2[id])).find((b) => b && COLLECTION_TYPES.has(String(b.type)));
  if (db) {
    const format = db.format;
    const collectionId = db.collection_id ?? format?.collection_pointer?.id;
    const viewIds = Array.isArray(db.view_ids) ? db.view_ids : [];
    const wanted = page.viewHex ? uuid(page.viewHex) : null;
    const viewId = wanted && viewIds.includes(wanted) ? wanted : viewIds[0];
    const spaceId = db.space_id ?? blocks2[pageId]?.spaceId;
    if (typeof collectionId !== "string" || typeof viewId !== "string" || typeof spaceId !== "string") {
      throw new AtsFetchError("notion: database block has no collection, view or space id", VENDOR6);
    }
    const view = unwrap2(recordMap?.collection_view?.[viewId]);
    if (!view) throw new AtsFetchError("notion: the board's view is missing, so its filter is unknown", VENDOR6);
    return { roles: [], collection: { collectionId, viewId, spaceId, view }, missing: 0 };
  }
  if (root.type !== "page") throw new AtsFetchError(`notion: ${page.pageHex} is not a page or database`, VENDOR6);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let missing = 0;
  const add = (b) => {
    if (!b || b.type !== "page" || seen.has(String(b.id))) return;
    seen.add(String(b.id));
    const r = toRole(b, page.ws, null);
    if (r) roles.push(r);
  };
  const walk = (ids, depth) => {
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const rec = blocks2[id];
      if (!rec) {
        missing++;
        continue;
      }
      const b = unwrap2(rec);
      if (!b || b.alive === false) continue;
      if (b.type === "page") {
        add(b);
        continue;
      }
      if (b.type === "alias") {
        const ptr = b.format?.alias_pointer?.id;
        if (typeof ptr === "string") add(unwrap2(blocks2[ptr]));
        continue;
      }
      for (const m of mentioned(b.properties?.title)) add(unwrap2(blocks2[m]));
      if (depth < MAX_DEPTH && Array.isArray(b.content)) walk(b.content, depth + 1);
    }
  };
  walk(content, 0);
  return { roles, collection: null, missing };
}
function parseNotionRows(json, ws, collectionId) {
  const j = json;
  const groups = j?.result?.reducerResults?.collection_group_results ?? null;
  const blockIds = groups?.blockIds;
  if (!Array.isArray(blockIds)) throw new AtsFetchError("notion: query response has no blockIds", VENDOR6);
  const blocks2 = j?.recordMap?.block ?? {};
  const schema = unwrap2(j?.recordMap?.collection?.[collectionId])?.schema ?? {};
  const locKey = Object.keys(schema).find((k) => /^locations?$/i.test(String(schema[k]?.name ?? "").trim()));
  const multi = locKey ? schema[locKey]?.type === "multi_select" : false;
  const roles = [];
  for (const id of blockIds) {
    if (typeof id !== "string") continue;
    const b = unwrap2(blocks2[id]);
    const raw = locKey ? richText(b?.properties?.[locKey]) : "";
    const location = multi ? joinLocations(raw.split(",")) : raw || null;
    const r = toRole(b, ws, location);
    if (r) roles.push(r);
  }
  return { roles, rows: blockIds.length };
}
async function post(ws, path, body, label) {
  return vendorJson(VENDOR6, `https://${ws}${SUFFIX2}/api/v3/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    label
  });
}
async function fetchJobs17(slug) {
  const page = readSlug2(slug);
  if (!page) throw new AtsFetchError(`notion slug malformed: ${slug}`, VENDOR6);
  const chunk = await post(
    page.ws,
    "loadPageChunk",
    { pageId: uuid(page.pageHex), limit: CHUNK_LIMIT, cursor: { stack: [] }, chunkNumber: 0, verticalColumns: false },
    `${page.ws} page`
  );
  const { roles, collection, missing } = parseNotionChunk(chunk, page);
  if (!collection) {
    const capped = roles.slice(0, MAX_ROLES10);
    return missing > 0 || roles.length > MAX_ROLES10 ? markTruncated(capped) : capped;
  }
  const query2 = collection.view.query2 ?? {};
  const result = await post(
    page.ws,
    "queryCollection?src=initial_load",
    {
      source: { type: "collection", id: collection.collectionId, spaceId: collection.spaceId },
      collectionView: { id: collection.viewId, spaceId: collection.spaceId },
      loader: {
        type: "reducer",
        reducers: { collection_group_results: { type: "results", limit: ROW_LIMIT } },
        sort: Array.isArray(query2.sort) ? query2.sort : [],
        ...query2.filter && typeof query2.filter === "object" ? { filter: query2.filter } : {},
        searchQuery: "",
        userTimeZone: "UTC"
      }
    },
    `${page.ws} rows`
  );
  const { roles: rows, rows: count } = parseNotionRows(result, page.ws, collection.collectionId);
  return count >= ROW_LIMIT ? markTruncated(rows.slice(0, MAX_ROLES10)) : rows.slice(0, MAX_ROLES10);
}
var notionAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["materialdepot/ec6f2724646d4dbc8ed546f60c23f703", "rotatedigital/ed82282a268440ffafc331b570c98ca8"],
  vendor: VENDOR6,
  displayName: "Notion",
  parseUrl: parseUrl15,
  fetchJobs: fetchJobs17,
  boardUrl: boardUrl17
};

// src/ats/jobvite.ts
var VENDOR7 = "jobvite";
var BOARD_HOSTS = /* @__PURE__ */ new Set(["jobs.jobvite.com", "careers.jobvite.com"]);
var SLUG_RE3 = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
var EID_RE = /companyEId\s*[:=]\s*['"]([A-Za-z0-9_-]{4,40})['"]/;
var RESERVED6 = /* @__PURE__ */ new Set(["api", "careers", "search", "jobs", "job", "companyjobs", "static", "assets"]);
var FEED_TIMEOUT_MS = 45e3;
var MAX_ROLES11 = 1e3;
function parseUrl16(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!BOARD_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  if (segs[0]?.toLowerCase() === "careers") segs.shift();
  const slug = segs[0]?.toLowerCase() ?? "";
  if (!SLUG_RE3.test(slug) || RESERVED6.has(slug)) return null;
  const jobId = segs[1]?.toLowerCase() === "job" && /^[A-Za-z0-9]{2,40}$/.test(segs[2] ?? "") ? segs[2] : null;
  return { slug, jobId };
}
function boardUrl18(slug) {
  return `https://jobs.jobvite.com/${encodeURIComponent(slug)}`;
}
function extractJobviteEid(html) {
  const m = typeof html === "string" ? html.match(EID_RE) : null;
  return m ? m[1] : null;
}
function tag2(block, name) {
  const open = `<${name}>`;
  const start = block.indexOf(open);
  if (start === -1) return "";
  const from = start + open.length;
  const end = block.indexOf(`</${name}>`, from);
  if (end === -1) return "";
  let v = block.slice(from, end).trim();
  if (v.startsWith("<![CDATA[") && v.endsWith("]]>")) v = v.slice(9, -3);
  return v.trim();
}
function postingLink(raw) {
  const v = inlineText(raw);
  if (!v) return null;
  return httpsUrl(v.replace(/^http:\/\//i, "https://"));
}
function parseJobviteXml(xml) {
  if (typeof xml !== "string") throw new AtsFetchError("jobvite: feed is not text", VENDOR7);
  if (!xml.includes("<result")) throw new AtsFetchError("jobvite: feed has no <result> element", VENDOR7);
  const roles = [];
  const locations = /* @__PURE__ */ new Map();
  let cursor = 0;
  for (; ; ) {
    const start = xml.indexOf("<job>", cursor);
    if (start === -1) break;
    const end = xml.indexOf("</job>", start + 5);
    if (end === -1) break;
    cursor = end + 6;
    const block = xml.slice(start + 5, end);
    const title = inlineText(tag2(block, "title"));
    const link = postingLink(tag2(block, "detail-url")) ?? postingLink(tag2(block, "apply-url"));
    if (!title || !link) continue;
    const location = inlineText(tag2(block, "location"));
    const seen = locations.get(link);
    if (seen) {
      if (location) seen.push(location);
      continue;
    }
    locations.set(link, location ? [location] : []);
    const category = inlineText(tag2(block, "category"));
    roles.push({
      externalRoleId: str(tag2(block, "id")) || link,
      title,
      location: null,
      departments: category ? [category] : [],
      absoluteUrl: link,
      jdText: htmlText(tag2(block, "description")),
      postedAt: dateOf(inlineText(tag2(block, "date")))
    });
  }
  for (const r of roles) r.location = joinLocations(locations.get(r.absoluteUrl) ?? []);
  return roles;
}
function isEmptyBoardRedirect(res) {
  const loc = res.headers.get("location") ?? "";
  try {
    const u = new URL(loc, "https://app.jobvite.com/");
    return u.hostname.endsWith("jobvite.com") && /nojobs/i.test(u.pathname);
  } catch {
    return false;
  }
}
async function fetchJobs18(slug) {
  if (!SLUG_RE3.test(slug) || RESERVED6.has(slug)) throw new AtsFetchError(`jobvite slug malformed: ${slug}`, VENDOR7);
  const html = await vendorText(VENDOR7, `https://jobs.jobvite.com/${encodeURIComponent(slug)}?fr=true&nl=1`, {
    label: `${slug} board page`,
    headers: { accept: "text/html" }
  });
  const eid = extractJobviteEid(html);
  if (!eid) throw new AtsFetchError(`jobvite: no companyEId on the ${slug} board page`, VENDOR7);
  const res = await vendorFetch(VENDOR7, `https://app.jobvite.com/CompanyJobs/Xml.aspx?c=${encodeURIComponent(eid)}`, {
    label: `${slug} feed`,
    timeoutMs: FEED_TIMEOUT_MS,
    returnRedirects: true
  });
  if (res.status >= 300 && res.status < 400) {
    if (isEmptyBoardRedirect(res)) return [];
    throw new AtsFetchError(`jobvite redirected the ${slug} feed (${res.status})`, VENDOR7);
  }
  let xml;
  try {
    xml = await res.text();
  } catch (e) {
    throw new AtsFetchError(`jobvite: could not read the ${slug} feed: ${e instanceof Error ? e.message : e}`, VENDOR7);
  }
  const roles = parseJobviteXml(xml);
  return roles.length > MAX_ROLES11 ? markTruncated(roles.slice(0, MAX_ROLES11)) : roles;
}
var jobviteAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["tylertech", "carfax"],
  vendor: VENDOR7,
  displayName: "Jobvite",
  parseUrl: parseUrl16,
  fetchJobs: fetchJobs18,
  boardUrl: boardUrl18
};

// src/ats/ultipro.ts
var VENDOR8 = "ultipro";
var HOST_RE2 = /^recruiting\d{0,2}\.ultipro\.(?:com|ca)$/;
var TENANT_RE4 = /^[A-Za-z0-9]{2,40}$/;
var BOARD_RE = /^[A-Za-z0-9-]{8,64}$/;
var PAGE_SIZE8 = 50;
var MAX_PAGES9 = 10;
var MAX_ROLES12 = 500;
function decodeSlug2(slug) {
  const [host, tenant, boardId, ...rest] = slug.split("/");
  if (rest.length || !host || !HOST_RE2.test(host) || !TENANT_RE4.test(tenant ?? "") || !BOARD_RE.test(boardId ?? "")) {
    return null;
  }
  return { host, tenant, boardId };
}
function base(b) {
  return `https://${b.host}/${b.tenant}/JobBoard/${b.boardId}`;
}
function parseUrl17(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const m = url.pathname.match(/^\/([^/]+)\/JobBoard\/([^/]+)/i);
  if (!m) return null;
  const slug = `${host}/${m[1]}/${m[2]}`;
  if (!decodeSlug2(slug)) return null;
  const id = url.searchParams.get("opportunityId");
  return { slug, jobId: id && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null };
}
function boardUrl19(slug) {
  const b = decodeSlug2(slug);
  return b ? base(b) : `https://recruiting.ultipro.com/${slug}`;
}
function searchBody(skip) {
  return {
    opportunitySearch: {
      Top: PAGE_SIZE8,
      Skip: skip,
      QueryString: "",
      OrderBy: [{ Value: "postedDateDesc", PropertyName: "PostedDate", Ascending: false }],
      Filters: []
    },
    matchCriteria: {
      PreferredJobs: [],
      Educations: [],
      LicenseAndCertifications: [],
      Skills: [],
      hasNoLicenses: false,
      SkippedSkills: []
    }
  };
}
function parseUltiproPage(b, json) {
  const page = json && typeof json === "object" ? json : {};
  if (!Array.isArray(page.opportunities)) {
    throw new AtsFetchError("ultipro: response has no opportunities array", VENDOR8);
  }
  const roles = [];
  for (const o of page.opportunities) {
    if (!o || typeof o !== "object") continue;
    const id = idOf(o.Id);
    const title = str(o.Title);
    if (!id || !title || !/^[A-Za-z0-9-]{1,64}$/.test(id)) continue;
    const locs = Array.isArray(o.Locations) ? o.Locations.map((l) => {
      const a = l?.Address ?? {};
      return place(a.City, a.State?.Code) || str(l?.LocalizedName);
    }) : [];
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(locs),
      departments: [],
      absoluteUrl: `${base(b)}/OpportunityDetail?opportunityId=${id}`,
      jdText: "",
      postedAt: dateOf(o.PostedDate)
    });
  }
  const total = typeof page.totalCount === "number" && Number.isFinite(page.totalCount) ? page.totalCount : null;
  return { roles, rows: page.opportunities.length, total };
}
async function fetchJobs19(slug) {
  const b = decodeSlug2(slug);
  if (!b) throw new AtsFetchError(`ultipro slug malformed: ${slug}`, VENDOR8);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let skip = 0;
  for (let page = 0; page < MAX_PAGES9; page++) {
    if (page > 0) await sleep2(250);
    const json = await vendorJson(VENDOR8, `${base(b)}/JobBoardView/LoadSearchResults`, {
      label: `${b.tenant} page ${page + 1}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(searchBody(skip))
    });
    const { roles: batch, rows, total } = parseUltiproPage(b, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    skip += rows;
    if (rows < PAGE_SIZE8 || added === 0 || total !== null && skip >= total) return roles.slice(0, MAX_ROLES12);
    if (roles.length >= MAX_ROLES12) break;
  }
  return markTruncated(roles.slice(0, MAX_ROLES12));
}
function extractOpportunityDetail(html) {
  if (typeof html !== "string") return null;
  const at = html.indexOf("CandidateOpportunityDetail(");
  if (at === -1) return null;
  const start = html.indexOf("{", at);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        const v = JSON.parse(html.slice(start, i + 1));
        return v && typeof v === "object" && !Array.isArray(v) ? v : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}
async function fetchRoleDetail4(absoluteUrl) {
  const parsed = parseUrl17(absoluteUrl);
  const b = parsed && decodeSlug2(parsed.slug);
  if (!parsed?.jobId || !b) return null;
  try {
    const html = await vendorText(VENDOR8, `${base(b)}/OpportunityDetail?opportunityId=${parsed.jobId}`, {
      label: `${b.tenant} posting ${parsed.jobId}`,
      headers: { accept: "text/html" }
    });
    const detail = extractOpportunityDetail(html);
    if (!detail || idOf(detail.Id).toLowerCase() !== parsed.jobId.toLowerCase()) return null;
    const jdText = htmlText(detail.Description);
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var ultiproAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: [
    "recruiting.ultipro.com/OCE1003OCNS/758136e3-00bb-455c-a999-27d98172635d",
    "recruiting2.ultipro.com/BRO1018BRACA/a06992cf-10e7-4e24-8932-26d607a3049e"
  ],
  vendor: VENDOR8,
  displayName: "UKG Pro",
  parseUrl: parseUrl17,
  fetchJobs: fetchJobs19,
  boardUrl: boardUrl19,
  fetchRoleDetail: fetchRoleDetail4
};

// src/ats/adpmyjobs.ts
var VENDOR9 = "adpmyjobs";
var HOST2 = "myjobs.adp.com";
var API3 = `https://${HOST2}/public/staffing/v1`;
var SITE_RE3 = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
var ORGOID_RE = /^[A-Za-z0-9]{8,64}$/;
var REQ_RE = /^[A-Za-z0-9_-]{1,64}$/;
var RESERVED7 = /* @__PURE__ */ new Set(["public", "admin", "static", "assets", "api"]);
var PAGE_SIZE9 = 200;
var MAX_PAGES10 = 3;
var MAX_ROLES13 = 500;
function validSite(s) {
  return SITE_RE3.test(s) && !RESERVED7.has(s.toLowerCase());
}
function parseUrl18(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST2) return null;
  const site = url.pathname.split("/").filter(Boolean)[0] ?? "";
  if (!validSite(site)) return null;
  const req = url.searchParams.get("reqId");
  return { slug: site, jobId: req && REQ_RE.test(req) ? req : null };
}
function boardUrl20(slug) {
  return `https://${HOST2}/${encodeURIComponent(slug)}/cx/job-listing`;
}
function postingUrl2(site, reqId) {
  return `https://${HOST2}/${encodeURIComponent(site)}/cx/job-details?rb=CareerSite&reqId=${encodeURIComponent(reqId)}`;
}
async function orgoidFor(site) {
  const json = await vendorJson(VENDOR9, `${API3}/career-site/${encodeURIComponent(site)}`, {
    label: `${site} career site`,
    headers: { "accept-language": "en-US" }
  });
  const orgoid = str(json?.orgoid);
  if (!ORGOID_RE.test(orgoid)) throw new AtsFetchError(`adpmyjobs: no orgoid for career site ${site}`, VENDOR9);
  return orgoid;
}
function locationOf4(row) {
  const list = Array.isArray(row.requisitionLocations) ? row.requisitionLocations : [];
  return joinLocations(
    list.map((loc) => {
      const a = loc?.address ?? {};
      const sub = str(a.countrySubdivisionLevel1?.codeValue);
      const region = /^[A-Za-z]{2,3}$/.test(sub) ? sub : str(a.countrySubdivisionLevel1?.longName) || sub;
      const nameCode = loc?.nameCode ?? {};
      return place(a.cityName, region, a.country?.codeValue) || str(nameCode.longName) || str(nameCode.shortName);
    })
  );
}
function parseAdpMyJobsPage(site, json) {
  const page = json && typeof json === "object" ? json : {};
  if (!Array.isArray(page.jobRequisitions)) {
    throw new AtsFetchError("adpmyjobs: response has no jobRequisitions array", VENDOR9);
  }
  const roles = [];
  for (const row of page.jobRequisitions) {
    if (!row || typeof row !== "object") continue;
    const reqId = idOf(row.reqId);
    const title = str(row.jobTitle) || str(row.publishedJobTitle) || str(row.requisitionTitle);
    if (!reqId || !title || !REQ_RE.test(reqId)) continue;
    roles.push({
      externalRoleId: reqId,
      title,
      location: locationOf4(row),
      departments: [],
      absoluteUrl: postingUrl2(site, reqId),
      jdText: "",
      postedAt: dateOf(row.postingDate)
    });
  }
  const total = typeof page.count === "number" && Number.isInteger(page.count) ? page.count : null;
  return { roles, rows: page.jobRequisitions.length, total };
}
async function fetchJobs20(slug) {
  if (!validSite(slug)) throw new AtsFetchError(`adpmyjobs site malformed: ${slug}`, VENDOR9);
  const orgoid = await orgoidFor(slug);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let skip = 0;
  for (let page = 0; page < MAX_PAGES10; page++) {
    if (page > 0) await sleep2(250);
    const json = await vendorJson(
      VENDOR9,
      `${API3}/job-requisitions?rb=CareerSite&$top=${PAGE_SIZE9}&$skip=${skip}`,
      { label: `${slug} page ${page + 1}`, headers: { orgoid, "accept-language": "en-US" } }
    );
    const { roles: batch, rows, total } = parseAdpMyJobsPage(slug, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    skip += rows;
    if (rows < PAGE_SIZE9 || added === 0 || total !== null && skip >= total) return roles.slice(0, MAX_ROLES13);
  }
  return markTruncated(roles.slice(0, MAX_ROLES13));
}
function adpMyJobsDetailText(json) {
  const list = json?.jobRequisitions;
  const d = Array.isArray(list) ? list[0] : null;
  if (!d) return "";
  return [htmlText(d.jobDescription), htmlText(d.jobQualifications)].filter(Boolean).join("\n\n");
}
async function fetchRoleDetail5(absoluteUrl) {
  const parsed = parseUrl18(absoluteUrl);
  if (!parsed?.jobId) return null;
  try {
    const orgoid = await orgoidFor(parsed.slug);
    const json = await vendorJson(
      VENDOR9,
      `${API3}/job-requisitions/${encodeURIComponent(parsed.jobId)}?rb=CareerSite&lang=en_US`,
      { label: `${parsed.slug} posting ${parsed.jobId}`, headers: { orgoid, "accept-language": "en-US" } }
    );
    const jdText = adpMyJobsDetailText(json);
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var adpmyjobsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["vitrocareers", "everbank"],
  vendor: VENDOR9,
  displayName: "ADP",
  parseUrl: parseUrl18,
  fetchJobs: fetchJobs20,
  boardUrl: boardUrl20,
  fetchRoleDetail: fetchRoleDetail5
};

// src/ats/adpwfn.ts
var VENDOR10 = "adpwfn";
var HOST3 = "workforcenow.adp.com";
var API4 = `https://${HOST3}/mascsr/default/careercenter/public/events/staffing/v1/job-requisitions`;
var PAGE = `https://${HOST3}/mascsr/default/mdf/recruitment/recruitment.html`;
var CID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
var CCID_RE = /^[0-9_]{1,40}$/;
var ITEM_RE = /^[A-Za-z0-9_-]{1,64}$/;
var PAGE_SIZE10 = 20;
var MAX_PAGES11 = 15;
var MAX_ROLES14 = 300;
function decodeSlug3(slug) {
  const [cid, ccId, ...rest] = slug.split("/");
  if (rest.length || !CID_RE.test(cid ?? "") || !CCID_RE.test(ccId ?? "")) return null;
  return { cid: cid.toLowerCase(), ccId };
}
function query(c) {
  return `cid=${c.cid}&ccId=${c.ccId}`;
}
function parseUrl19(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST3) return null;
  if (!url.pathname.toLowerCase().startsWith("/mascsr/")) return null;
  const cid = url.searchParams.get("cid") ?? "";
  const ccId = url.searchParams.get("ccId") ?? url.searchParams.get("amp;ccId") ?? "19000101_000001";
  const slug = `${cid.toLowerCase()}/${ccId}`;
  if (!decodeSlug3(slug)) return null;
  const job = url.searchParams.get("jwId");
  return { slug, jobId: job && ITEM_RE.test(job) ? job : null };
}
function boardUrl21(slug) {
  const c = decodeSlug3(slug);
  return c ? `${PAGE}?${query(c)}&lang=en_US` : PAGE;
}
function field(group, kind, code) {
  const list = group?.[kind];
  if (!Array.isArray(list)) return null;
  return list.find(
    (f) => f?.nameCode?.codeValue === code
  ) ?? null;
}
function postingUrl3(c, itemId, externalId) {
  const jobId = externalId && ITEM_RE.test(externalId) ? externalId : itemId;
  return `${PAGE}?${query(c)}&lang=en_US&type=JS&jobId=${encodeURIComponent(jobId)}&jwId=${encodeURIComponent(itemId)}`;
}
function parseAdpWfnPage(c, json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new AtsFetchError("adpwfn: unrecognized job-requisitions response", VENDOR10);
  }
  const page = json;
  const total = typeof page.meta?.totalNumber === "number" ? page.meta.totalNumber : null;
  if (!Array.isArray(page.jobRequisitions)) {
    if (total === 0) return { roles: [], rows: 0, total };
    throw new AtsFetchError("adpwfn: response has no jobRequisitions array", VENDOR10);
  }
  const roles = [];
  for (const job of page.jobRequisitions) {
    if (!job || typeof job !== "object") continue;
    const itemId = str(job.itemID);
    const title = str(job.requisitionTitle);
    if (!itemId || !title || !ITEM_RE.test(itemId)) continue;
    const ext = str(field(job.customFieldGroup, "stringFields", "ExternalJobID")?.stringValue);
    const locs = Array.isArray(job.requisitionLocations) ? job.requisitionLocations.map((l) => {
      const nc = l?.nameCode ?? {};
      const a = l?.address ?? {};
      return str(nc.shortName) || str(nc.longName) || place(a.cityName, a.countrySubdivisionLevel1?.codeValue, a.country?.codeValue);
    }) : [];
    roles.push({
      externalRoleId: itemId,
      title,
      location: joinLocations(locs),
      departments: [],
      absoluteUrl: postingUrl3(c, itemId, ext),
      jdText: "",
      postedAt: dateOf(job.postDate) ?? dateOf(field(job.customFieldGroup, "dateFields", "PostingDate")?.dateValue)
    });
  }
  return { roles, rows: page.jobRequisitions.length, total };
}
async function fetchJobs21(slug) {
  const c = decodeSlug3(slug);
  if (!c) throw new AtsFetchError(`adpwfn slug malformed: ${slug}`, VENDOR10);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let skip = 1;
  for (let page = 0; page < MAX_PAGES11; page++) {
    if (page > 0) await sleep2(250);
    const json = await vendorJson(
      VENDOR10,
      `${API4}?${query(c)}&$skip=${skip}&$top=${PAGE_SIZE10}&lang=en_US&locale=en_US`,
      { label: `${c.cid} page ${page + 1}` }
    );
    const { roles: batch, rows, total } = parseAdpWfnPage(c, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    skip += rows;
    if (rows === 0 || added === 0 || (total !== null ? skip > total : rows < PAGE_SIZE10)) {
      return roles.slice(0, MAX_ROLES14);
    }
  }
  return markTruncated(roles.slice(0, MAX_ROLES14));
}
async function fetchRoleDetail6(absoluteUrl) {
  const parsed = parseUrl19(absoluteUrl);
  const c = parsed && decodeSlug3(parsed.slug);
  if (!parsed?.jobId || !c) return null;
  try {
    const json = await vendorJson(
      VENDOR10,
      `${API4}/${encodeURIComponent(parsed.jobId)}?${query(c)}&lang=en_US&locale=en_US`,
      { label: `${c.cid} posting ${parsed.jobId}` }
    );
    const jdText = htmlText(json?.requisitionDescription);
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var adpwfnAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: [
    "1dcd2925-907c-4887-a661-50e303514cc2/19000101_000001",
    "a9401484-8017-4771-aac5-f519238232c4/19000101_000001"
  ],
  vendor: VENDOR10,
  displayName: "ADP Workforce Now",
  parseUrl: parseUrl19,
  fetchJobs: fetchJobs21,
  boardUrl: boardUrl21,
  fetchRoleDetail: fetchRoleDetail6
};

// src/ats/paycom.ts
var VENDOR11 = "paycom";
var ROOT = "paycomonline.net";
var KEY_RE = /^[0-9A-Fa-f]{16,64}$/;
var PREFIX_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?){0,2}$/;
var JOB_RE = /^[A-Za-z0-9_-]{1,64}$/;
var TAKE = 300;
function decodeSlug4(slug) {
  const parts = slug.split("/");
  if (parts.length === 1) return KEY_RE.test(parts[0]) ? { host: `www.${ROOT}`, key: parts[0] } : null;
  if (parts.length !== 2 || !PREFIX_RE.test(parts[0]) || parts[0] === "www" || !KEY_RE.test(parts[1])) return null;
  return { host: `${parts[0]}.${ROOT}`, key: parts[1] };
}
function encodeSlug2(host, key) {
  return host === `www.${ROOT}` ? key : `${host.slice(0, -(ROOT.length + 1))}/${key}`;
}
function parseUrl20(raw) {
  let url;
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
  const slug = encodeSlug2(host, m[1]);
  if (!decodeSlug4(slug)) return null;
  return { slug, jobId: m[2] && JOB_RE.test(m[2]) ? m[2] : null };
}
function careerPage(t) {
  return `https://${t.host}/v4/ats/web.php/portal/${t.key}/career-page`;
}
function boardUrl22(slug) {
  const t = decodeSlug4(slug);
  return t ? careerPage(t) : `https://www.${ROOT}/`;
}
function extractPaycomSession(html) {
  if (typeof html !== "string" || !html) return null;
  const token = (html.match(/eyJ0eXAiOiJKV1Qi[A-Za-z0-9_.-]+/) ?? [])[0];
  const flat = html.replace(/\\/g, "");
  const svc = (flat.match(/atsPortalMantleServiceUrl"?\s*:?\s*"?(https:\/\/[a-z0-9.-]+\.paycomonline\.net\/?)/i) ?? [])[1];
  if (!token || !svc) return null;
  return { token, serviceUrl: svc.endsWith("/") ? svc : `${svc}/` };
}
function parsePaycomPreviews(t, json) {
  const page = json && typeof json === "object" ? json : {};
  if (!Array.isArray(page.jobPostingPreviews)) {
    throw new AtsFetchError("paycom: response has no jobPostingPreviews array", VENDOR11);
  }
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const p of page.jobPostingPreviews) {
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
      postedAt: dateOf(p.postedOn)
    });
  }
  const total = typeof page.jobPostingPreviewsCount === "number" ? page.jobPostingPreviewsCount : null;
  return { roles, total };
}
async function fetchJobs22(slug) {
  const t = decodeSlug4(slug);
  if (!t) throw new AtsFetchError(`paycom slug malformed: ${slug}`, VENDOR11);
  const html = await vendorText(VENDOR11, careerPage(t), { label: `${t.key} career page`, headers: { accept: "text/html" } });
  const session = extractPaycomSession(html);
  if (!session) throw new AtsFetchError(`paycom: no token or service URL on the ${t.key} career page`, VENDOR11);
  let svcHost;
  try {
    svcHost = new URL(session.serviceUrl).hostname;
  } catch {
    throw new AtsFetchError("paycom: malformed service URL", VENDOR11);
  }
  if (!svcHost.endsWith(`.${ROOT}`)) throw new AtsFetchError(`paycom: untrusted service host ${svcHost}`, VENDOR11);
  const json = await vendorJson(VENDOR11, `${session.serviceUrl}api/ats/job-posting-previews/search`, {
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
        sortOption: ""
      }
    })
  });
  const { roles, total } = parsePaycomPreviews(t, json);
  return total !== null && total > roles.length ? markTruncated(roles) : roles;
}
var paycomAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["67DF45E5041B62E94A0B0059AB78D154", "2FD820BD80EC5D7EE4BCD8B153EE41EB"],
  vendor: VENDOR11,
  displayName: "Paycom",
  parseUrl: parseUrl20,
  fetchJobs: fetchJobs22,
  boardUrl: boardUrl22
};

// src/ats/csod.ts
var VENDOR12 = "csod";
var SUFFIX3 = ".csod.com";
var TENANT_RE5 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var CORP_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;
var ID_RE2 = /^[A-Za-z0-9_-]{1,64}$/;
var RESERVED8 = /* @__PURE__ */ new Set(["www", "api", "static", "cdn", "help", "status"]);
var PAGE_SIZE11 = 25;
var MAX_PAGES12 = 20;
var MAX_ROLES15 = 500;
function decodeSlug5(slug) {
  const [tenant, site, corp, ...rest] = slug.split("/");
  if (rest.length || !TENANT_RE5.test(tenant ?? "") || RESERVED8.has(tenant) || !/^\d{1,6}$/.test(site ?? "")) return null;
  const c = corp ?? tenant;
  if (!CORP_RE.test(c)) return null;
  return { tenant, siteId: Number(site), corp: c };
}
function encodeSlug3(s) {
  return s.corp === s.tenant ? `${s.tenant}/${s.siteId}` : `${s.tenant}/${s.siteId}/${s.corp}`;
}
function origin3(s) {
  return `https://${s.tenant}${SUFFIX3}`;
}
function parseUrl21(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(SUFFIX3)) return null;
  const tenant = host.slice(0, -SUFFIX3.length);
  const m = url.pathname.match(/^\/ux\/ats\/careersite\/(\d{1,6})(?:\/|$)/i);
  if (!m) return null;
  const site = decodeSlug5(`${tenant}/${m[1]}/${url.searchParams.get("c") || tenant}`);
  if (!site) return null;
  const req = url.pathname.match(/\/requisition\/([^/]+)/i)?.[1];
  return { slug: encodeSlug3(site), jobId: req && ID_RE2.test(req) ? req : null };
}
function boardUrl23(slug) {
  const s = decodeSlug5(slug);
  return s ? `${origin3(s)}/ux/ats/careersite/${s.siteId}/home?c=${encodeURIComponent(s.corp)}` : `https://csod.com/`;
}
function extractCsodToken(html) {
  const m = typeof html === "string" ? html.match(/"token"\s*:\s*"([A-Za-z0-9._-]+)"/) : null;
  return m ? m[1] : null;
}
function cookieHeader(setCookies) {
  const jar = /* @__PURE__ */ new Map();
  for (const raw of setCookies) {
    const pair = raw.split(";", 1)[0].trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}
function parseCsodPage(s, json) {
  const data = json?.data;
  if (!data || !Array.isArray(data.requisitions)) {
    throw new AtsFetchError("csod: response has no data.requisitions array", VENDOR12);
  }
  const roles = [];
  for (const r of data.requisitions) {
    if (!r || typeof r !== "object") continue;
    const id = idOf(r.requisitionId);
    const title = inlineText(r.displayJobTitle);
    if (!id || !title || !ID_RE2.test(id)) continue;
    const locs = Array.isArray(r.locations) ? r.locations.map((l) => place(l?.city, l?.state, l?.country)) : [];
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(locs),
      departments: [],
      absoluteUrl: `${origin3(s)}/ux/ats/careersite/${s.siteId}/home/requisition/${id}?c=${encodeURIComponent(s.corp)}`,
      jdText: "",
      postedAt: dateOf(str(r.postingEffectiveDate))
    });
  }
  const total = typeof data.totalCount === "number" && Number.isFinite(data.totalCount) ? data.totalCount : null;
  return { roles, rows: data.requisitions.length, total };
}
async function fetchJobs23(slug) {
  const s = decodeSlug5(slug);
  if (!s) throw new AtsFetchError(`csod slug malformed: ${slug}`, VENDOR12);
  const home = await vendorFetch(VENDOR12, boardUrl23(slug), { label: `${slug} home`, headers: { accept: "text/html" } });
  const setCookies = typeof home.headers.getSetCookie === "function" ? home.headers.getSetCookie() : [];
  const cookie = cookieHeader(setCookies);
  let html;
  try {
    html = await home.text();
  } catch (e) {
    throw new AtsFetchError(`csod: could not read the ${slug} home page: ${e instanceof Error ? e.message : e}`, VENDOR12);
  }
  const token = extractCsodToken(html);
  if (!token) throw new AtsFetchError(`csod: no anonymous token on the ${slug} home page`, VENDOR12);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES12; page++) {
    if (page > 1) await sleep2(150);
    const json = await vendorJson(VENDOR12, `${origin3(s)}/services/x/career-site/v1/search`, {
      label: `${slug} page ${page}`,
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...cookie ? { cookie } : {}
      },
      body: JSON.stringify({
        careerSiteId: s.siteId,
        careerSitePageId: s.siteId,
        pageNumber: page,
        pageSize: PAGE_SIZE11,
        cultureId: 1,
        cultureName: "en-US",
        searchText: "",
        states: [],
        countryCodes: [],
        cities: [],
        placeID: "",
        radius: null,
        postingsWithinDays: null,
        customFieldCheckboxKeys: [],
        customFieldDropdowns: [],
        customFieldRadios: []
      })
    });
    const { roles: batch, rows, total } = parseCsodPage(s, json);
    let added = 0;
    for (const r of batch) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      added++;
    }
    if (rows < PAGE_SIZE11 || added === 0 || total !== null && page * PAGE_SIZE11 >= total) {
      return roles.slice(0, MAX_ROLES15);
    }
    if (roles.length >= MAX_ROLES15) break;
  }
  return markTruncated(roles.slice(0, MAX_ROLES15));
}
var csodAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["linde/20", "turnerconstruction/1"],
  vendor: VENDOR12,
  displayName: "Cornerstone",
  parseUrl: parseUrl21,
  fetchJobs: fetchJobs23,
  boardUrl: boardUrl23
};

// src/ats/taleo.ts
var VENDOR13 = "taleo";
var TENANT_RE6 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var SECTION_RE = /^[A-Za-z0-9_.-]{1,64}$/;
var JOB_RE2 = /^[A-Za-z0-9_-]{1,40}$/;
var RESERVED_TENANTS = /* @__PURE__ */ new Set(["www", "tre", "chp", "static", "api"]);
var PORTAL_RES = [
  /[?&]portal=(\d{3,20})/,
  /portal(?:Id)?['"]?\s*[:=]\s*['"]?(\d{3,20})/i,
  /name=["']portal["'][^>]*value=["'](\d{3,20})["']/i
];
var PAGE_SIZE_GUESS = 25;
var MAX_PAGES13 = 20;
var MAX_ROLES16 = 500;
function origin4(tenant) {
  return `https://${tenant}.taleo.net`;
}
function splitSlug(slug) {
  const [tenant, section, ...rest] = slug.split("/");
  if (rest.length || !tenant || !section) return null;
  if (!TENANT_RE6.test(tenant) || RESERVED_TENANTS.has(tenant) || !SECTION_RE.test(section)) return null;
  return { tenant, section };
}
function parseUrl22(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const m = host.match(/^([a-z0-9-]+)\.taleo\.net$/);
  if (!m) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  if (segs[0]?.toLowerCase() !== "careersection") return null;
  const section = segs[1] ?? "";
  if (section.toLowerCase() === "rest") return null;
  const slug = `${m[1]}/${section}`;
  if (!splitSlug(slug)) return null;
  const job = url.searchParams.get("job");
  const jobId = /jobdetail\.ftl$/i.test(url.pathname) && job && JOB_RE2.test(job) ? job : null;
  return { slug, jobId };
}
function boardUrl24(slug) {
  const p = splitSlug(slug);
  if (!p) return "";
  return `${origin4(p.tenant)}/careersection/${encodeURIComponent(p.section)}/jobsearch.ftl?lang=en`;
}
function postingUrl4(tenant, section, id) {
  return `${origin4(tenant)}/careersection/${encodeURIComponent(section)}/jobdetail.ftl?job=${encodeURIComponent(id)}&lang=en`;
}
function extractTaleoPortal(html) {
  if (typeof html !== "string") return null;
  for (const re of PORTAL_RES) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}
var DATE_LIKE = /^(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9}\.? \d{4})$/;
function locationOf5(v) {
  const t = v.trim();
  if (t.startsWith("[")) {
    try {
      const arr = JSON.parse(t);
      if (Array.isArray(arr)) {
        const parts = arr.map((x) => inlineText(str(x))).filter(Boolean);
        return parts.length ? [...new Set(parts)].join("; ") : null;
      }
    } catch {
    }
  }
  return inlineText(t) || null;
}
function taleoRole(row, tenant, section) {
  const id = idOf(row?.contestNo) || idOf(row?.jobId);
  if (!id || !JOB_RE2.test(id)) return null;
  const cols = Array.isArray(row.column) ? row.column.map((c) => typeof c === "string" ? c : str(c)) : [];
  const title = inlineText(cols[0] ?? "");
  if (!title) return null;
  let location = null;
  let postedAt = null;
  for (const c of cols.slice(1)) {
    const t = c.trim();
    if (!t) continue;
    if (!postedAt && DATE_LIKE.test(t)) {
      postedAt = dateOf(t);
      if (postedAt) continue;
    }
    if (!location) location = locationOf5(t);
  }
  return {
    externalRoleId: id,
    title,
    location,
    departments: [],
    absoluteUrl: postingUrl4(tenant, section, id),
    jdText: "",
    postedAt
  };
}
function cookieHeader2(res) {
  const h = res.headers;
  const list = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
  return list.map((c) => c.split(";")[0].trim()).filter((c) => /^[^=\s]+=/.test(c)).join("; ");
}
function searchBody2(pageNo) {
  return JSON.stringify({
    multilineEnabled: false,
    sortingSelection: { sortBySelectionParam: "5", ascendingSortingOrder: "true" },
    fieldData: { fields: { KEYWORD: "", LOCATION: "" }, valid: true },
    filterSelectionParam: { searchFilterSelections: [] },
    advancedSearchFiltersSelectionParam: { searchFilterSelections: [] },
    pageNo
  });
}
async function fetchJobs24(slug) {
  const p = splitSlug(slug);
  if (!p) throw new AtsFetchError(`taleo slug malformed: ${slug}`, VENDOR13);
  const base2 = origin4(p.tenant);
  const shell = await vendorFetch(VENDOR13, `${base2}/careersection/${encodeURIComponent(p.section)}/jobsearch.ftl?lang=en`, {
    label: `${slug} search page`,
    headers: { accept: "text/html" }
  });
  let html;
  try {
    html = await shell.text();
  } catch (e) {
    throw new AtsFetchError(`taleo: could not read the ${slug} search page: ${e instanceof Error ? e.message : e}`, VENDOR13);
  }
  const portal = extractTaleoPortal(html);
  if (!portal) throw new AtsFetchError(`taleo: no portal id on the ${slug} search page`, VENDOR13);
  const cookies = cookieHeader2(shell);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let total = null;
  for (let page = 1; page <= MAX_PAGES13; page++) {
    if (page > 1) await sleep2(250);
    const json = await vendorJson(
      VENDOR13,
      `${base2}/careersection/rest/jobboard/searchjobs?lang=en&portal=${encodeURIComponent(portal)}`,
      {
        label: `${slug} page ${page}`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-requested-with": "XMLHttpRequest",
          tz: "America/Toronto",
          tzname: "America/Toronto",
          ...cookies ? { cookie: cookies } : {}
        },
        body: searchBody2(page)
      }
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.requisitionList)) {
      throw new AtsFetchError(`taleo: ${slug} page ${page} has no requisitionList`, VENDOR13);
    }
    const t = Number(json.pagingData?.totalCount);
    if (Number.isFinite(t) && t >= 0) total = t;
    let added = 0;
    for (const row of json.requisitionList) {
      const role = taleoRole(row, p.tenant, p.section);
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (added === 0) break;
    if (total !== null && roles.length >= total) break;
    if (total === null && json.requisitionList.length < PAGE_SIZE_GUESS) break;
    if (roles.length >= MAX_ROLES16) return markTruncated(roles.slice(0, MAX_ROLES16));
    if (page === MAX_PAGES13) return markTruncated(roles);
  }
  return roles.length > MAX_ROLES16 ? markTruncated(roles.slice(0, MAX_ROLES16)) : roles;
}
async function fetchRoleDetail7(absoluteUrl) {
  const parsed = parseUrl22(absoluteUrl);
  if (!parsed?.jobId) return null;
  const p = splitSlug(parsed.slug);
  if (!p) return null;
  try {
    const res = await vendorFetch(VENDOR13, postingUrl4(p.tenant, p.section, parsed.jobId), {
      label: `${parsed.slug} posting ${parsed.jobId}`,
      headers: { accept: "text/html" }
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var taleoAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["hca/0hca", "uab/ext"],
  vendor: VENDOR13,
  displayName: "Taleo",
  parseUrl: parseUrl22,
  fetchJobs: fetchJobs24,
  boardUrl: boardUrl24,
  fetchRoleDetail: fetchRoleDetail7
};

// src/ats/trakstar.ts
var VENDOR14 = "trakstar";
var API5 = "https://jsapi.recruiterbox.com/v1/openings";
var CLIENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED9 = /* @__PURE__ */ new Set(["www", "app", "api", "jsapi", "help", "support", "static", "status", "blog"]);
var PAGE_SIZE12 = 100;
var MAX_PAGES14 = 10;
var MAX_ROLES17 = 1e3;
function validClient(c) {
  return CLIENT_RE.test(c) && !RESERVED9.has(c);
}
function parseUrl23(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.(?:hire\.trakstar\.com|recruiterbox\.com)$/);
  if (!m || !validClient(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "jobs" && /^[A-Za-z0-9_-]{1,40}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}
function boardUrl25(slug) {
  return `https://${slug}.hire.trakstar.com/`;
}
function trakstarRole(o, client) {
  const id = idOf(o?.id);
  const title = inlineText(o?.title);
  if (!id || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !title) return null;
  const onTenant = (h) => h === `${client}.hire.trakstar.com` || h === `${client}.recruiterbox.com`;
  const link = httpsUrl(o.hosted_url, onTenant) ?? `https://${client}.hire.trakstar.com/jobs/${encodeURIComponent(id)}/`;
  const loc = o.location && typeof o.location === "object" ? place(o.location.city, o.location.state, o.location.country) : "";
  const remote = o.allows_remote === true;
  const location = remote ? loc ? `${loc} (Remote)` : "Remote" : loc || null;
  return {
    externalRoleId: id,
    title,
    location,
    departments: [],
    absoluteUrl: link,
    jdText: htmlText(o.description),
    postedAt: null
  };
}
async function fetchJobs25(slug) {
  if (!validClient(slug)) throw new AtsFetchError(`trakstar slug malformed: ${slug}`, VENDOR14);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 0; page < MAX_PAGES14; page++) {
    if (page > 0) await sleep2(200);
    const offset = page * PAGE_SIZE12;
    const json = await vendorJson(
      VENDOR14,
      `${API5}?client_name=${encodeURIComponent(slug)}&limit=${PAGE_SIZE12}&offset=${offset}`,
      { label: `${slug} offset ${offset}` }
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.objects)) {
      throw new AtsFetchError(`trakstar: ${slug} answer has no objects list`, VENDOR14);
    }
    const rawTotal = json.meta?.total ?? json.meta?.total_count;
    const total = Number.isFinite(Number(rawTotal)) ? Number(rawTotal) : null;
    let added = 0;
    for (const o of json.objects) {
      const role = trakstarRole(o, slug);
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (added === 0 || json.objects.length < PAGE_SIZE12) break;
    if (total !== null && offset + PAGE_SIZE12 >= total) break;
    if (roles.length >= MAX_ROLES17 || page === MAX_PAGES14 - 1) return markTruncated(roles.slice(0, MAX_ROLES17));
  }
  return roles;
}
var trakstarAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["whatfix101", "midea"],
  vendor: VENDOR14,
  displayName: "Trakstar Hire",
  parseUrl: parseUrl23,
  fetchJobs: fetchJobs25,
  boardUrl: boardUrl25
};

// src/ats/isolved-core.ts
var ISOLVED_TENANT_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var DOMAIN_RES = [
  /\/core\/jobs\/(\d{1,12})/,
  /data-domain-id\s*=\s*["'](\d{1,12})["']/i,
  /domainId['"]?\s*[:=]\s*['"]?(\d{1,12})/,
  /siteId['"]?\s*[:=]\s*['"]?(\d{1,12})/
];
var MAX_ROLES18 = 1e3;
function extractIsolvedDomainId(html) {
  if (typeof html !== "string") return null;
  for (const re of DOMAIN_RES) {
    const m = html.match(re);
    if (m) return m[1];
  }
  return null;
}
function parseIsolvedJobs(vendor, json, origin9) {
  const data = json?.data;
  if (!data || !Array.isArray(data.jobs)) throw new AtsFetchError(`${vendor}: jobs answer has no data.jobs list`, vendor);
  const host = new URL(origin9).hostname;
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const j of data.jobs) {
    const id = idOf(j?.id);
    const title = inlineText(j?.title);
    if (!id || !/^\d{1,12}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const link = httpsUrl(j.jobUrl, (h) => h === host) ?? `${origin9}/jobs/${id}`;
    const location = inlineText(j.jobLocation) || place(j.city, j.abbreviation || j.stateName) || null;
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: link,
      jdText: "",
      postedAt: dateOf(inlineText(j.startDateRef))
    });
  }
  return roles;
}
async function fetchIsolvedBoard(vendor, origin9, label, getParams = {}) {
  const html = await vendorText(vendor, `${origin9}/jobs/`, { label: `${label} board page`, headers: { accept: "text/html" } });
  const domainId = extractIsolvedDomainId(html);
  if (!domainId) throw new AtsFetchError(`${vendor}: no domain id on the ${label} board page`, vendor);
  const json = await vendorJson(vendor, `${origin9}/core/jobs/${domainId}?getParams=${encodeURIComponent(JSON.stringify(getParams))}`, {
    label: `${label} jobs`,
    headers: { "x-requested-with": "XMLHttpRequest" }
  });
  const roles = parseIsolvedJobs(vendor, json, origin9);
  return roles.length > MAX_ROLES18 ? markTruncated(roles.slice(0, MAX_ROLES18)) : roles;
}
async function fetchIsolvedDetail(vendor, url) {
  try {
    const res = await vendorFetch(vendor, url, { label: "posting", headers: { accept: "text/html" } });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}

// src/ats/applicantpro.ts
var VENDOR15 = "applicantpro";
var RESERVED10 = /* @__PURE__ */ new Set(["www", "feeds", "api", "app", "admin", "static", "help", "support", "blog"]);
function validTenant4(t) {
  return ISOLVED_TENANT_RE.test(t) && !RESERVED10.has(t);
}
function origin5(tenant) {
  return `https://${tenant}.applicantpro.com`;
}
function parseUrl24(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const segs = url.pathname.split("/").filter(Boolean);
  if (host === "www.applicantpro.com" || host === "applicantpro.com") {
    const t = segs[0] === "openings" ? (segs[1] ?? "").toLowerCase() : "";
    return validTenant4(t) ? { slug: t, jobId: null } : null;
  }
  const m = host.match(/^([a-z0-9-]+)\.applicantpro\.com$/);
  if (!m || !validTenant4(m[1])) return null;
  const jobId = segs[0] === "jobs" && /^\d{1,12}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}
function boardUrl26(slug) {
  return `${origin5(slug)}/jobs/`;
}
async function fetchJobs26(slug) {
  if (!validTenant4(slug)) throw new AtsFetchError(`applicantpro slug malformed: ${slug}`, VENDOR15);
  return fetchIsolvedBoard(VENDOR15, origin5(slug), slug);
}
async function fetchRoleDetail8(absoluteUrl) {
  const parsed = parseUrl24(absoluteUrl);
  if (!parsed?.jobId) return null;
  return fetchIsolvedDetail(VENDOR15, `${origin5(parsed.slug)}/jobs/${parsed.jobId}`);
}
var applicantproAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["airbusspaceanddefense", "agtexas"],
  vendor: VENDOR15,
  displayName: "ApplicantPro",
  parseUrl: parseUrl24,
  fetchJobs: fetchJobs26,
  boardUrl: boardUrl26,
  fetchRoleDetail: fetchRoleDetail8
};

// src/ats/clearcompany.ts
var VENDOR16 = "clearcompany";
var API6 = "https://careers-api.clearcompany.com/v1";
var GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var PAGE_SIZE13 = 100;
var MAX_PAGES15 = 10;
var MAX_ROLES19 = 1e3;
function parseUrl25(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  let guid = "";
  if (host === "careers-api.clearcompany.com") {
    const segs = url.pathname.split("/").filter(Boolean);
    if (segs[0] === "v1") guid = segs[1] ?? "";
  } else if (host === "careers-content.clearcompany.com") {
    guid = url.searchParams.get("siteId") ?? "";
  } else {
    return null;
  }
  guid = guid.toLowerCase();
  return GUID_RE.test(guid) ? { slug: guid, jobId: null } : null;
}
function boardUrl27(slug) {
  return `https://careers-content.clearcompany.com/js/v1/career-site.js?siteId=${encodeURIComponent(slug)}`;
}
function clearCompanyRole(r) {
  const id = idOf(r?.id) || idOf(r?.userDefinedId);
  const title = inlineText(r?.positionTitle);
  const link = httpsUrl(r?.applyLink);
  if (!id || !title || !link) return null;
  const locs = [];
  if (Array.isArray(r.locations)) {
    for (const l of r.locations) {
      if (!l || typeof l !== "object") continue;
      const p = place(l.city, l.subdivision, l.country);
      if (l.isRemote === true) locs.push(p ? `${p} (Remote)` : "Remote");
      else if (p) locs.push(p);
    }
  }
  if (!locs.length) {
    const flat = typeof r.location === "string" ? inlineText(r.location) : "";
    if (flat) locs.push(flat);
  }
  return {
    externalRoleId: id,
    title,
    location: joinLocations(locs),
    departments: [],
    absoluteUrl: link,
    jdText: htmlText(r.description),
    postedAt: dateOf(r.postedDate) ?? dateOf(r.openDate)
  };
}
async function fetchJobs27(slug) {
  if (!GUID_RE.test(slug)) throw new AtsFetchError(`clearcompany slug malformed: ${slug}`, VENDOR16);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 0; page < MAX_PAGES15; page++) {
    if (page > 0) await sleep2(200);
    const json = await vendorJson(
      VENDOR16,
      `${API6}/${slug}?pageIndex=${page}&pageSize=${PAGE_SIZE13}`,
      { label: `${slug} page ${page}` }
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.results)) {
      throw new AtsFetchError(`clearcompany: ${slug} page ${page} has no results list`, VENDOR16);
    }
    const total = Number.isFinite(Number(json.totalCount)) ? Number(json.totalCount) : null;
    let added = 0;
    for (const r of json.results) {
      const role = clearCompanyRole(r);
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
      added++;
    }
    if (json.results.length === 0 || added === 0) break;
    if (total !== null && roles.length >= total) break;
    if (roles.length >= MAX_ROLES19 || page === MAX_PAGES15 - 1) return markTruncated(roles.slice(0, MAX_ROLES19));
  }
  return roles;
}
var clearcompanyAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["4090ca43-87fc-97bf-a110-ae2c8b2780e3", "4361bb05-661a-244a-5a08-a2c460c6ef26"],
  vendor: VENDOR16,
  displayName: "ClearCompany",
  parseUrl: parseUrl25,
  fetchJobs: fetchJobs27,
  boardUrl: boardUrl27
};

// src/ats/prevueaps.ts
var VENDOR17 = "prevueaps";
var GET_PARAMS = {
  showDate: true,
  showLocation: true,
  showEmploymentType: true,
  showCategory: true,
  showClassification: true,
  showWorkplaceType: true,
  customCategoryTitle: ""
};
var RESERVED11 = /* @__PURE__ */ new Set(["www", "api", "app", "admin", "static", "help", "support"]);
function validTenant5(t) {
  return ISOLVED_TENANT_RE.test(t) && !RESERVED11.has(t);
}
function origin6(tenant) {
  return `https://${tenant}.prevueaps.ca`;
}
function parseUrl26(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.prevueaps\.ca$/);
  if (!m || !validTenant5(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "jobs" && /^\d{1,12}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}
function boardUrl28(slug) {
  return `${origin6(slug)}/jobs/`;
}
async function fetchJobs28(slug) {
  if (!validTenant5(slug)) throw new AtsFetchError(`prevueaps slug malformed: ${slug}`, VENDOR17);
  return fetchIsolvedBoard(VENDOR17, origin6(slug), slug, GET_PARAMS);
}
async function fetchRoleDetail9(absoluteUrl) {
  const parsed = parseUrl26(absoluteUrl);
  if (!parsed?.jobId) return null;
  return fetchIsolvedDetail(VENDOR17, `${origin6(parsed.slug)}/jobs/${parsed.jobId}`);
}
var prevueapsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["communitylivingbc", "princegeorgejobs"],
  vendor: VENDOR17,
  displayName: "PrevueAPS",
  parseUrl: parseUrl26,
  fetchJobs: fetchJobs28,
  boardUrl: boardUrl28,
  fetchRoleDetail: fetchRoleDetail9
};

// src/ats/avature.ts
var VENDOR18 = "avature";
var HOST_RE3 = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.avature\.net$/;
var RESERVED12 = /* @__PURE__ */ new Set(["www", "api", "static", "eu", "us"]);
var DEFAULT_PATH = "/careers/SearchJobs";
var LIST_PATH_RE = /^(?:\/[A-Za-z]{2}_[A-Za-z]{2})?\/[A-Za-z0-9_-]{1,40}\/(?:SearchJobs|JobOpenings[A-Za-z0-9_-]{0,60})$/;
var PAGE_SIZE14 = 6;
var MAX_PAGES16 = 40;
var PAGE_DELAY_MS2 = 250;
function splitSlug2(slug) {
  const i = slug.indexOf("/");
  const host = (i === -1 ? slug : slug.slice(0, i)).toLowerCase();
  const path = i === -1 ? DEFAULT_PATH : slug.slice(i);
  const m = host.match(HOST_RE3);
  if (!m || RESERVED12.has(m[1])) return null;
  if (!LIST_PATH_RE.test(path)) return null;
  return { host, path };
}
function parseUrl27(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  const m = host.match(HOST_RE3);
  if (!m || RESERVED12.has(m[1])) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const detail = path.match(/^((?:\/[A-Za-z]{2}_[A-Za-z]{2})?\/[A-Za-z0-9_-]{1,40})\/JobDetail(?:\/[^/]*)?\/(\d{1,12})$/);
  if (detail) {
    const listPath = `${detail[1]}/SearchJobs`;
    return { slug: listPath === DEFAULT_PATH ? host : `${host}${listPath}`, jobId: detail[2] };
  }
  if (LIST_PATH_RE.test(path) && path !== DEFAULT_PATH) return { slug: `${host}${path}`, jobId: null };
  return { slug: host, jobId: null };
}
function boardUrl29(slug) {
  const p = splitSlug2(slug);
  return p ? `https://${p.host}${p.path}` : "";
}
var CARD_START = /<(article|div)\b[^>]*class=["'](?:article )?article--(?:result|jobs)\b[^"']*["']/gi;
var LISTING_PAGE = /class\s*=\s*["'][^"']*(?<![\w-])list-controls(?![\w-])/i;
var MONTHS = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11
};
function cards(html) {
  const starts = [...html.matchAll(CARD_START)];
  return starts.map((m, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].index : html.length;
    const block = html.slice(m.index, end);
    if (m[1].toLowerCase() === "article") {
      const close = block.indexOf("</article>");
      return close === -1 ? block : block.slice(0, close);
    }
    return block;
  });
}
function postedOf(block) {
  const m = block.match(/Posted\s+(\d{1,2})-([A-Za-z]{3})-(\d{4})/);
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()];
  return mon === void 0 ? null : new Date(Date.UTC(Number(m[3]), mon, Number(m[1])));
}
function locationOf6(block) {
  const m = block.match(/list-item-location[^>]*>([\s\S]*?)<\/span>/i) || block.match(/subtitle--location[^>]*>([\s\S]*?)<\/span>/i) || block.match(/class=["'][^"']*\blocation\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div|li)>/i);
  return m ? inlineText(m[1]) || null : null;
}
function idOfLink(u) {
  const m = u.pathname.match(/\/JobDetail(?:\/[^/]*)?\/(\d{1,12})\/?$/);
  if (m) return m[1];
  const q = u.searchParams.get("jobId");
  return /\/JobDetail\/?$/.test(u.pathname) && q && /^\d{1,12}$/.test(q) ? q : null;
}
function parseAvaturePage(html, host) {
  if (typeof html !== "string") throw new AtsFetchError("avature: list page is not text", VENDOR18);
  const roles = [];
  const blocks2 = cards(html);
  for (const block of blocks2) {
    const link = block.match(/article__header__text__title[^>]*>\s*<a\b[^>]*href=["']([^"']*\/JobDetail[/?][^"']+)["'][^>]*>([\s\S]*?)<\/a>/i) || block.match(/<a\b[^>]*href=["']([^"']*\/JobDetail[/?][^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const title = inlineText(link[2]);
    if (!title) continue;
    let u;
    try {
      u = new URL(decodeEntities(link[1]), `https://${host}/`);
    } catch {
      continue;
    }
    if (u.hostname.toLowerCase() !== host || u.protocol !== "https:" && u.protocol !== "http:") continue;
    u.protocol = "https:";
    const id = idOfLink(u);
    if (!id) continue;
    roles.push({
      externalRoleId: id,
      title,
      location: locationOf6(block),
      departments: [],
      absoluteUrl: u.href,
      jdText: "",
      postedAt: postedOf(block)
    });
  }
  return { roles, cards: blocks2.length, listing: LISTING_PAGE.test(html) };
}
async function fetchJobs29(slug) {
  const p = splitSlug2(slug);
  if (!p) throw new AtsFetchError(`avature slug malformed: ${slug}`, VENDOR18);
  const base2 = `https://${p.host}${p.path}`;
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let param = "jobOffset";
  let canSwitch = true;
  const getPage = async (key, page) => {
    const url = page === 0 ? base2 : `${base2}?${key}=${page * PAGE_SIZE14}`;
    const html = await vendorText(VENDOR18, url, { label: `${slug} page ${page + 1}`, headers: { accept: "text/html" } });
    const parsed = parseAvaturePage(html, p.host);
    if (parsed.roles.length === 0 && !parsed.listing) {
      throw new AtsFetchError(`avature: ${slug} page ${page + 1} is not a job list (a challenge or error page?)`, VENDOR18);
    }
    if (parsed.roles.length === 0 && parsed.cards > 0) {
      throw new AtsFetchError(`avature: ${slug} has job cards but none could be read`, VENDOR18);
    }
    return parsed;
  };
  const absorb = (list) => {
    let fresh = 0;
    for (const r of list) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      fresh++;
    }
    return fresh;
  };
  for (let page = 0; page < MAX_PAGES16; page++) {
    if (page > 0) await sleep2(PAGE_DELAY_MS2);
    let res = await getPage(param, page);
    let fresh = absorb(res.roles);
    if (fresh === 0 && res.roles.length > 0 && canSwitch && page === 1) {
      canSwitch = false;
      await sleep2(PAGE_DELAY_MS2);
      const alt = await getPage("offset", page);
      const altFresh = absorb(alt.roles);
      if (altFresh > 0) {
        param = "offset";
        res = alt;
        fresh = altFresh;
      }
    }
    if (page === 1) canSwitch = false;
    if (fresh === 0 || res.roles.length < PAGE_SIZE14) return roles;
  }
  return markTruncated(roles);
}
var avatureAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["delta.avature.net/en_US/careers/SearchJobs", "synopsys.avature.net"],
  vendor: VENDOR18,
  displayName: "Avature",
  parseUrl: parseUrl27,
  fetchJobs: fetchJobs29,
  boardUrl: boardUrl29
};

// src/ats/jazzhr.ts
var VENDOR19 = "jazzhr";
var TENANT_RE7 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var ID_RE3 = /^[A-Za-z0-9]{4,40}$/;
var RESERVED13 = /* @__PURE__ */ new Set(["www", "app", "api", "static", "help", "support"]);
var MAX_ROLES20 = 1e3;
function validTenant6(t) {
  return TENANT_RE7.test(t) && !RESERVED13.has(t);
}
function origin7(tenant) {
  return `https://${tenant}.applytojob.com`;
}
function parseUrl28(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.applytojob\.com$/);
  if (!m || !validTenant6(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "apply" && ID_RE3.test(segs[1] ?? "") && segs[1] !== "jobs" ? segs[1] : null;
  return { slug: m[1], jobId };
}
function boardUrl30(slug) {
  return `${origin7(slug)}/apply`;
}
function postingOf(href, base2) {
  try {
    const u = new URL(decodeEntities(href), base2);
    if (u.origin !== base2) return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs[0] !== "apply" || !ID_RE3.test(segs[1] ?? "") || segs[1] === "jobs") return null;
    u.search = "";
    u.hash = "";
    return { id: segs[1], url: u.href };
  } catch {
    return null;
  }
}
var CARD_RE = /<li\b[^>]*class=["'][^"']*\blist-group-item\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
var LINK_RE = /<a\b[^>]*href=["']([^"']*\/apply\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
function parseJazzhrBoard(html, tenant) {
  if (typeof html !== "string") throw new AtsFetchError("jazzhr: board page is not text", VENDOR19);
  const base2 = origin7(tenant);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (href, rawTitle, location) => {
    const p = postingOf(href, base2);
    const title = inlineText(rawTitle);
    if (!p || !title || seen.has(p.id)) return;
    seen.add(p.id);
    roles.push({ externalRoleId: p.id, title, location, departments: [], absoluteUrl: p.url, jdText: "", postedAt: null });
  };
  for (const m of html.matchAll(CARD_RE)) {
    const card = m[1];
    const link = new RegExp(LINK_RE.source, "i").exec(card);
    if (!link) continue;
    const loc = card.match(/fa-map-marker[^>]*>\s*(?:<\/i>)?\s*([^<]+)/i);
    add(link[1], link[2], loc ? inlineText(loc[1]) || null : null);
  }
  for (const m of html.matchAll(LINK_RE)) add(m[1], m[2], null);
  if (roles.length === 0 && /href=["'][^"']*\/apply\/[A-Za-z0-9]{4,40}\//i.test(html)) {
    throw new AtsFetchError("jazzhr: board has posting links but no readable cards", VENDOR19);
  }
  return roles;
}
async function fetchJobs30(slug) {
  if (!validTenant6(slug)) throw new AtsFetchError(`jazzhr slug malformed: ${slug}`, VENDOR19);
  const html = await vendorText(VENDOR19, boardUrl30(slug), { label: `${slug} board`, headers: { accept: "text/html" } });
  const roles = parseJazzhrBoard(html, slug);
  return roles.length > MAX_ROLES20 ? markTruncated(roles.slice(0, MAX_ROLES20)) : roles;
}
async function fetchRoleDetail10(absoluteUrl) {
  const parsed = parseUrl28(absoluteUrl);
  if (!parsed?.jobId) return null;
  try {
    const path = new URL(absoluteUrl).pathname;
    const res = await vendorFetch(VENDOR19, `${origin7(parsed.slug)}${path}`, {
      label: `${parsed.slug} posting ${parsed.jobId}`,
      headers: { accept: "text/html" }
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var jazzhrAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["celanese", "nsiindustries"],
  vendor: VENDOR19,
  displayName: "JazzHR",
  parseUrl: parseUrl28,
  fetchJobs: fetchJobs30,
  boardUrl: boardUrl30,
  fetchRoleDetail: fetchRoleDetail10
};

// src/ats/zohorecruit.ts
var VENDOR20 = "zohorecruit";
var HOST_RE4 = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.zohorecruit\.(?:com|ca|eu|in|com\.au|jp|sa|com\.cn)$/;
var RESERVED14 = /* @__PURE__ */ new Set(["www", "api", "help", "static", "accounts"]);
var BOARD_PATH = "/jobs/Careers";
var MAX_ROLES21 = 1e3;
function validHost(h) {
  const m = h.match(HOST_RE4);
  return !!m && !RESERVED14.has(m[1]);
}
function parseUrl29(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!validHost(host)) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0]?.toLowerCase() === "jobs" && segs[1]?.toLowerCase() === "careers" && /^\d{1,30}$/.test(segs[2] ?? "") ? segs[2] : null;
  return { slug: host, jobId };
}
function boardUrl31(slug) {
  return `https://${slug}${BOARD_PATH}`;
}
var INPUT_RE = /<input\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
function extractZohoRecords(html) {
  if (typeof html !== "string" || !html.trim()) throw new AtsFetchError("zohorecruit: empty careers page", VENDOR20);
  let value = null;
  for (const [tag3] of html.matchAll(INPUT_RE)) {
    if (!/\sid\s*=\s*["']?jobs["'\s/>]/i.test(tag3)) continue;
    const attr2 = tag3.match(/\svalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    value = attr2 ? attr2[1] ?? attr2[2] ?? "" : "";
    break;
  }
  if (value === null) {
    throw new AtsFetchError("zohorecruit: no jobs list on the careers page (unknown tenant or legacy site)", VENDOR20);
  }
  let parsed;
  try {
    parsed = JSON.parse(decodeEntities(value));
  } catch {
    throw new AtsFetchError("zohorecruit: jobs list is not JSON", VENDOR20);
  }
  if (!Array.isArray(parsed)) throw new AtsFetchError("zohorecruit: jobs list is not an array", VENDOR20);
  return parsed;
}
function parseZohoRecords(records, host) {
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const r of records) {
    if (!r || typeof r !== "object" || r.Is_Locked === true || r.Publish === false) continue;
    const id = idOf(r.id);
    const title = str(r.Posting_Title) || str(r.Job_Opening_Name);
    if (!/^\d{1,30}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const where = place(r.City, r.State, r.Country);
    const location = r.Remote_Job === true ? where ? `${where} (Remote)` : "Remote" : where || null;
    roles.push({
      externalRoleId: id,
      title,
      location,
      departments: [],
      absoluteUrl: `https://${host}${BOARD_PATH}/${id}`,
      jdText: htmlText(r.Job_Description),
      postedAt: dateOf(r.Date_Opened)
    });
  }
  return roles;
}
async function fetchJobs31(slug) {
  if (!validHost(slug)) throw new AtsFetchError(`zohorecruit slug malformed: ${slug}`, VENDOR20);
  const html = await vendorText(VENDOR20, boardUrl31(slug), { label: `${slug} careers page`, headers: { accept: "text/html" } });
  const roles = parseZohoRecords(extractZohoRecords(html), slug);
  return roles.length > MAX_ROLES21 ? markTruncated(roles.slice(0, MAX_ROLES21)) : roles;
}
var zohorecruitAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["qrcgroup.zohorecruit.com", "greathirehr.zohorecruit.com"],
  vendor: VENDOR20,
  displayName: "Zoho Recruit",
  parseUrl: parseUrl29,
  fetchJobs: fetchJobs31,
  boardUrl: boardUrl31
};

// src/ats/successfactorsclassic.ts
var VENDOR21 = "successfactorsclassic";
var HOST_RE5 = /^career\d{0,3}\.successfactors\.(?:com|eu)$/;
var COMPANY_RE2 = /^[A-Za-z0-9_-]{1,64}$/;
var LOCALE_RE2 = /^[a-z]{2}_[A-Z]{2}$/;
var CONTROLLER = "careerJobSearchControllerProxy";
var FALLBACK_VIEW_ID = "/ui/rcmcareer/pages/careersite/career.jsp.xhtml";
var PAGE_SIZE15 = 50;
var MAX_PAGES17 = 10;
var PAGE_DELAY_MS3 = 250;
function splitSlug3(slug) {
  const [host, company, ...rest] = slug.split("/");
  if (rest.length || !host || !company) return null;
  if (!HOST_RE5.test(host) || !COMPANY_RE2.test(company)) return null;
  return { host, company };
}
function parseUrl30(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (!HOST_RE5.test(host)) return null;
  if (url.pathname.replace(/\/+$/, "").toLowerCase() !== "/career") return null;
  const company = url.searchParams.get("company") ?? "";
  if (!COMPANY_RE2.test(company)) return null;
  const job = url.searchParams.get("career_job_req_id");
  return {
    slug: `${host}/${company}`,
    jobId: job && /^\d{1,20}$/.test(job) ? job : null
  };
}
function boardUrl32(slug) {
  const p = splitSlug3(slug);
  return p ? `https://${p.host}/career?company=${encodeURIComponent(p.company)}` : "";
}
function dwrParams(params) {
  const lines = [];
  let n = 0;
  const enc = (v) => {
    if (v === null || v === void 0) return "null:null";
    if (typeof v === "string") return `string:${encodeURIComponent(v)}`;
    if (typeof v === "number") return `number:${v}`;
    if (typeof v === "boolean") return `boolean:${v}`;
    const ref = (x) => {
      const id = `c0-e${++n}`;
      lines.push(`${id}=${enc(x)}`);
      return `reference:${id}`;
    };
    if (Array.isArray(v)) return `Array:[${v.map(ref).join(",")}]`;
    return `Object_Object:{${Object.entries(v).map(([k, x]) => `${k}:${ref(x)}`).join(", ")}}`;
  };
  const top = params.map((p, i) => `c0-param${i}=${enc(p)}`);
  return [...lines, ...top];
}
function unescapeJs(s) {
  const simple = {
    n: "\n",
    r: "\r",
    t: "	",
    b: "\b",
    f: "\f",
    v: "\v",
    "0": "\0"
  };
  return s.replace(
    /\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g,
    (_m, e) => e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : simple[e] ?? e
  );
}
function parseDwr(text) {
  if (typeof text !== "string")
    throw new AtsFetchError("successfactors: DWR reply is not text", VENDOR21);
  if (/^dwr\.engine\._remoteHandleException\(/m.test(text)) {
    const message2 = /"message":"([^"]{0,200})"/.exec(text)?.[1] ?? "unknown";
    throw new AtsFetchError(`successfactors: DWR error: ${message2}`, VENDOR21);
  }
  if (!/^dwr\.engine\._remoteHandleCallback\(/m.test(text)) {
    throw new AtsFetchError(
      "successfactors: reply is not a DWR reply (session or CSRF key rejected, or a login page)",
      VENDOR21
    );
  }
  const code = text.replace(
    /"(?:[^"\\]|\\.)*"/g,
    (lit) => `"${" ".repeat(lit.length - 2)}"`
  );
  const vars = /* @__PURE__ */ new Map();
  for (const m of code.matchAll(/var (s\d+)=(\{\}|\[\]);/g))
    vars.set(m[1], m[2] === "{}" ? {} : []);
  const val = (tok) => {
    if (tok[0] === '"') return unescapeJs(tok.slice(1, -1));
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (tok === "null") return null;
    return /^s\d+$/.test(tok) ? vars.get(tok) : Number(tok);
  };
  const ASSIGN = /(s\d+)(?:\.(\w+)|\['([^']*)'\]|\[(\d+)\])=("(?:[^"\\]|\\.)*"|-?[\d.]+|true|false|null|s\d+);/g;
  for (const m of code.matchAll(ASSIGN)) {
    const target = vars.get(m[1]);
    if (!target) continue;
    const end = m.index + m[0].length - 1;
    const start = end - m[5].length;
    const key = m[2] ?? m[3] ?? m[4];
    if (key === "__proto__" || key === "constructor" || key === "prototype")
      continue;
    target[key] = val(text.slice(start, end));
  }
  return [...vars.values()];
}
function dateParser(dates, lang) {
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
function parseSfSearch(objects, host, lang) {
  const results = objects.find(
    (o) => !Array.isArray(o) && Array.isArray(o.postings)
  );
  if (!results)
    throw new AtsFetchError(
      "successfactors: no postings list in the search reply",
      VENDOR21
    );
  const prefix2 = typeof results.detailURLPrefix === "string" ? results.detailURLPrefix : "";
  const rows = results.postings.filter(
    (p) => !!p && typeof p === "object"
  );
  if (rows.length && !/^\/career\?/.test(prefix2)) {
    throw new AtsFetchError(
      "successfactors: postings but no usable detail link prefix",
      VENDOR21
    );
  }
  const toDate = dateParser(
    rows.map((p) => typeof p.postingDate === "string" ? p.postingDate : "").filter(Boolean),
    lang
  );
  const roles = [];
  const keys = [];
  for (const p of rows) {
    const id = typeof p.id === "number" ? String(p.id) : typeof p.id === "string" ? p.id.trim() : "";
    const title = typeof p.title === "string" ? inlineText(decodeEntities(p.title)) : "";
    keys.push(`${id}|${title}`);
    if (!/^\d{1,20}$/.test(id) || !title) continue;
    const locale = typeof p.defaultLocale === "string" && LOCALE_RE2.test(p.defaultLocale) ? p.defaultLocale : null;
    const path = prefix2.replace(/%5f/gi, "_").replace(
      /(rcm_site_locale=)[A-Za-z_]+/,
      (m, k) => locale ? k + locale : m
    );
    roles.push({
      externalRoleId: id,
      title,
      location: null,
      departments: [],
      absoluteUrl: `https://${host}${path}${id}`,
      jdText: "",
      postedAt: typeof p.postingDate === "string" ? toDate(p.postingDate) : null
    });
  }
  const total = Number.isInteger(results.postingCount) ? results.postingCount : null;
  return { roles, keys, total };
}
function cookieHeader3(res) {
  const h = res.headers;
  const list = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
  return list.map((c) => c.split(";")[0].trim()).filter((c) => /^[^=\s]+=/.test(c)).join("; ");
}
function scriptSessionId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex2 = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return hex2 + String(bytes[0] % 1e3);
}
async function fetchJobs32(slug) {
  const p = splitSlug3(slug);
  if (!p)
    throw new AtsFetchError(`successfactors slug malformed: ${slug}`, VENDOR21);
  const origin9 = `https://${p.host}`;
  const searchPage = `/career?company=${encodeURIComponent(p.company)}&navBarLevel=JOB_SEARCH`;
  const boot = await vendorFetch(VENDOR21, `${origin9}${searchPage}`, {
    label: `${slug} search page`,
    headers: { accept: "text/html" }
  });
  let html;
  try {
    html = await boot.text();
  } catch (e) {
    throw new AtsFetchError(
      `successfactors: could not read the ${slug} search page: ${e instanceof Error ? e.message : e}`,
      VENDOR21
    );
  }
  const key = /ajaxSecKey="([^"]{1,200})"/.exec(html)?.[1];
  if (!key)
    throw new AtsFetchError(
      `successfactors: no session key on the ${slug} search page (login page or changed markup)`,
      VENDOR21
    );
  const viewId = /AjaxService\.setViewId\('([^']{1,200})'\)/.exec(html)?.[1] ?? FALLBACK_VIEW_ID;
  const lang = /<html[^>]*\blang="([^"]{1,20})"/i.exec(html)?.[1] ?? "en";
  const cookie = cookieHeader3(boot);
  let batch = 0;
  const dwr = async (method, page, params) => {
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
      ""
    ].join("\n");
    const text = await vendorText(
      VENDOR21,
      `${origin9}/xi/ajax/remoting/call/plaincall/${CONTROLLER}.${method}.dwr`,
      {
        label: `${slug} ${method}`,
        method: "POST",
        headers: {
          "content-type": "text/plain",
          accept: "*/*",
          origin: origin9,
          referer: `${origin9}${searchPage}`,
          "x-csrf-token": key,
          "x-ajax-token": key,
          viewid: viewId,
          "x-subaction": "0",
          "x-sap-page-info": `companyId=${p.company}`,
          ...cookie ? { cookie } : {}
        },
        body
      }
    );
    return parseDwr(text);
  };
  const init = await dwr("getInitialJobSearchData", searchPage, [
    {
      filterOnly: "Y",
      jobAlertId: "",
      returnToList: "",
      browserTimeZone: "UTC"
    }
  ]);
  const objs = init.filter(
    (o) => !Array.isArray(o)
  );
  const filters = objs.filter(
    (o) => typeof o.fieldName === "string" && "fieldType" in o
  );
  const languages = objs.map((o) => o.value).filter((v) => typeof v === "string" && LOCALE_RE2.test(v));
  if (!filters.length || !languages.length) {
    throw new AtsFetchError(
      "successfactors: no filter fields or languages in the initial data",
      VENDOR21
    );
  }
  const searchScope = objs.find((o) => typeof o.searchScope === "string")?.searchScope ?? "1";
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
        filters.filter((f) => f.fieldType === "picklist").map((f) => [f.fieldName, []])
      ),
      radialField: null,
      searchScope
    },
    null
  ]);
  const summaryPage = `/career?company=${encodeURIComponent(p.company)}&career%5fns=job%5flisting%5fsummary&navBarLevel=JOB%5fSEARCH&_s.crb=${encodeURIComponent(key)}`;
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  const seenKeys = /* @__PURE__ */ new Set();
  let total = null;
  for (let page = 1; page <= MAX_PAGES17; page++) {
    if (page > 1) await sleep2(PAGE_DELAY_MS3);
    let reply;
    try {
      reply = await dwr("search", summaryPage, [
        {
          pagination: {
            currentPage: page,
            endRow: page * PAGE_SIZE15,
            increaseCandSummaryPagination: false,
            pageSize: String(PAGE_SIZE15),
            startRow: (page - 1) * PAGE_SIZE15 + 1,
            totalCount: total ?? 0
          },
          sortByColumn: "JOB_POSTING_DATE",
          sortOrder: "DESC"
        }
      ]);
    } catch (e) {
      if (page === 1) throw e;
      return markTruncated(roles);
    }
    let parsed;
    try {
      parsed = parseSfSearch(reply, p.host, lang);
    } catch (e) {
      if (page === 1) throw e;
      return markTruncated(roles);
    }
    total = parsed.total ?? total;
    if (page > 1 && parsed.keys.length > 0 && parsed.keys.every((k) => seenKeys.has(k))) {
      return total !== null && seenKeys.size >= total ? roles : markTruncated(roles);
    }
    for (const k of parsed.keys) seenKeys.add(k);
    for (const r of parsed.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
    }
    if (parsed.keys.length < PAGE_SIZE15) break;
    if (page === MAX_PAGES17 && !(total !== null && seenKeys.size >= total))
      return markTruncated(roles);
  }
  if (total !== null && total > 0 && roles.length === 0) {
    throw new AtsFetchError(
      "successfactors: postings counted but none read",
      VENDOR21
    );
  }
  return roles;
}
var successfactorsclassicAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: [
    "career4.successfactors.com/ARAMARKPROD",
    "career8.successfactors.com/brevardcou"
  ],
  vendor: VENDOR21,
  displayName: "SuccessFactors",
  parseUrl: parseUrl30,
  fetchJobs: fetchJobs32,
  boardUrl: boardUrl32
};

// src/ats/recruitee.ts
var VENDOR22 = "recruitee";
var SLUG_RE4 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED15 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "api",
  "help",
  "support",
  "blog",
  "status",
  "careers",
  "static"
]);
var MAX_ROLES22 = 2e3;
var TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) UTC$/;
var validSlug = (s) => SLUG_RE4.test(s) && !RESERVED15.has(s);
function parseUrl31(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.recruitee\.com$/);
  if (!m || !validSlug(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const jobId = segs[0] === "o" && /^[A-Za-z0-9_-]{1,120}$/.test(segs[1] ?? "") ? segs[1] : null;
  return { slug: m[1], jobId };
}
function boardUrl33(slug) {
  return `https://${slug}.recruitee.com/`;
}
function recruiteeDate(v) {
  const m = typeof v === "string" ? TIMESTAMP_RE.exec(v.trim()) : null;
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const ok = dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && dt.getUTCHours() === h && dt.getUTCMinutes() === mi;
  return ok ? dt : null;
}
function locationOf7(o) {
  const names = Array.isArray(o.locations) ? o.locations.map(
    (l) => l && typeof l === "object" ? place(l.name, l.city, l.country) : ""
  ).filter(Boolean) : [];
  const remote = o.remote === true;
  if (names.length > 0) {
    const unique = [...new Set(names)];
    return joinLocations(
      remote && !unique.some((n) => /remote/i.test(n)) ? [...unique, "Remote"] : unique
    );
  }
  const single = place(o.location, o.city, o.country);
  const withRemote = remote && !/remote/i.test(single) ? place(single, "Remote") : single;
  return withRemote || null;
}
function recruiteeRole(o) {
  const id = idOf(o?.id);
  const title = inlineText(o?.title);
  if (!id || !/^[A-Za-z0-9_-]{1,40}$/.test(id) || !title || /\(sample\)/i.test(title))
    return null;
  const link = httpsUrl(o.careers_url) ?? httpsUrl(o.url);
  if (!link) return null;
  const jd = [htmlText(o.description), htmlText(o.requirements)].filter(Boolean).join("\n\n");
  const department = str(o.department);
  return {
    externalRoleId: id,
    title,
    location: locationOf7(o),
    departments: department ? [department] : [],
    absoluteUrl: link,
    jdText: jd,
    postedAt: recruiteeDate(o.published_at)
  };
}
async function fetchJobs33(slug) {
  if (!validSlug(slug))
    throw new AtsFetchError(`recruitee slug malformed: ${slug}`, VENDOR22);
  const json = await vendorJson(
    VENDOR22,
    `https://${slug}.recruitee.com/api/offers/`,
    {
      label: `${slug} offers`
    }
  );
  if (!json || typeof json !== "object" || !Array.isArray(json.offers)) {
    throw new AtsFetchError(
      `recruitee: ${slug} answer has no offers list`,
      VENDOR22
    );
  }
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const o of json.offers) {
    const role = o && typeof o === "object" ? recruiteeRole(o) : null;
    if (!role || seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    roles.push(role);
    if (roles.length >= MAX_ROLES22) return markTruncated(roles);
  }
  return roles;
}
var recruiteeAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["bunq", "channable"],
  vendor: VENDOR22,
  displayName: "Recruitee",
  parseUrl: parseUrl31,
  fetchJobs: fetchJobs33,
  boardUrl: boardUrl33
};

// src/ats/xml-helpers.ts
function maskCdata(xml) {
  const parts = [];
  const masked = xml.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>/g,
    (_m, body) => {
      parts.push(body);
      return `\0${parts.length - 1}\0`;
    }
  );
  return { masked, parts };
}
function unmask(text, parts) {
  return text.split(/\u0000(\d+)\u0000/).map(
    (piece, i) => i % 2 === 1 ? parts[Number(piece)] ?? "" : decodeEntities(piece)
  ).join("");
}
function tagText(block, parts, name) {
  const re = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}\\s*>`, "i");
  const m = re.exec(block);
  return m ? unmask(m[1], parts).trim() : "";
}
function blocks(masked, name) {
  return masked.match(
    new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?</${name}\\s*>`, "gi")
  ) ?? [];
}
function openCount(masked, name) {
  return (masked.match(new RegExp(`<${name}(?:\\s[^>]*)?>`, "gi")) ?? []).length;
}

// src/ats/personio.ts
var VENDOR23 = "personio";
var LABEL_RE2 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED16 = /* @__PURE__ */ new Set([
  "www",
  "api",
  "app",
  "static",
  "help",
  "support",
  "status"
]);
var MAX_ROLES23 = 2e3;
function hostOf(slug) {
  const [label, tld = "de", ...rest] = slug.split(".");
  if (rest.length || !LABEL_RE2.test(label) || RESERVED16.has(label)) return null;
  if (tld !== "de" && tld !== "com") return null;
  if (slug.endsWith(".de")) return null;
  return `${label}.jobs.personio.${tld}`;
}
function parseUrl32(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.jobs\.personio\.(de|com)$/);
  if (!m) return null;
  const slug = m[2] === "com" ? `${m[1]}.com` : m[1];
  if (!hostOf(slug)) return null;
  const job = url.pathname.match(/^\/job\/(\d{1,15})\/?$/);
  return { slug, jobId: job ? job[1] : null };
}
function boardUrl34(slug) {
  const host = hostOf(slug);
  return host ? `https://${host}/` : "";
}
function parsePersonioXml(xml, host) {
  if (typeof xml !== "string" || !/<workzag-jobs\b/i.test(xml)) {
    throw new AtsFetchError(
      `personio: ${host}/xml is not a Personio feed`,
      VENDOR23
    );
  }
  const { masked, parts } = maskCdata(xml);
  if (!/<\/workzag-jobs\s*>|<workzag-jobs\b[^>]*\/>/i.test(masked)) {
    throw new AtsFetchError(`personio: ${host}/xml was cut short`, VENDOR23);
  }
  const positions = blocks(masked, "position");
  if (positions.length !== openCount(masked, "position")) {
    throw new AtsFetchError(
      `personio: ${host}/xml has an unclosed position`,
      VENDOR23
    );
  }
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const block of positions) {
    const descBlock = /<jobDescriptions\b[^>]*>([\s\S]*?)<\/jobDescriptions\s*>/i.exec(
      block
    )?.[1] ?? "";
    const scalar = block.replace(
      /<jobDescriptions\b[^>]*>[\s\S]*?<\/jobDescriptions\s*>/gi,
      ""
    );
    const id = tagText(scalar, parts, "id");
    const title = inlineText(tagText(scalar, parts, "name"));
    if (!/^\d{1,15}$/.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const offices = [
      ...scalar.matchAll(/<office\b[^>]*>([\s\S]*?)<\/office\s*>/gi)
    ].map((m) => inlineText(tagText(`<o>${m[1]}</o>`, parts, "o")));
    const jd = blocks(descBlock, "jobDescription").map((d) => {
      const heading = inlineText(tagText(d, parts, "name"));
      const body = htmlText(tagText(d, parts, "value"));
      return body ? heading ? `${heading}
${body}` : body : "";
    }).filter(Boolean).join("\n\n");
    const department = inlineText(tagText(scalar, parts, "department"));
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(offices),
      departments: department ? [department] : [],
      absoluteUrl: `https://${host}/job/${id}`,
      jdText: jd,
      postedAt: dateOf(tagText(scalar, parts, "createdAt"))
    });
  }
  if (positions.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `personio: ${host}/xml has positions but none could be read`,
      VENDOR23
    );
  }
  return roles;
}
async function fetchJobs34(slug) {
  const host = hostOf(slug);
  if (!host)
    throw new AtsFetchError(`personio slug malformed: ${slug}`, VENDOR23);
  const xml = await vendorText(VENDOR23, `https://${host}/xml`, {
    label: `${slug} feed`,
    headers: { accept: "application/xml, text/xml" }
  });
  const roles = parsePersonioXml(xml, host);
  return roles.length > MAX_ROLES23 ? markTruncated(roles.slice(0, MAX_ROLES23)) : roles;
}
var personioAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["tado", "1komma5grad"],
  vendor: VENDOR23,
  displayName: "Personio",
  parseUrl: parseUrl32,
  fetchJobs: fetchJobs34,
  boardUrl: boardUrl34
};

// src/ats/join.ts
var VENDOR24 = "join";
var SLUG_RE5 = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
var RESERVED17 = /* @__PURE__ */ new Set(["sitemap.xml", "search", "jobs"]);
var GRAPHQL = "https://join.com/candidate-api/graphql";
var PAGE_SIZE16 = 100;
var MAX_PAGES18 = 20;
var QUERY = `query PublicJobsList($input: PublicJobsQueryInput!) {
  publicJobs(input: $input) {
    items { id title createdAt descriptionHtml workplaceType remoteType remoteRegion { name } city { cityName countryName } country { name } }
    pageInfo { pageCount }
  }
}`;
var validSlug2 = (s) => SLUG_RE5.test(s) && !RESERVED17.has(s.toLowerCase());
function parseUrl33(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== "join.com") return null;
  const segs = url.pathname.split("/").filter(Boolean);
  if (segs[0] !== "companies" || !segs[1] || !validSlug2(segs[1])) return null;
  const job = /^(\d{1,15})(?:-|$)/.exec(segs[2] ?? "");
  return { slug: segs[1], jobId: job ? job[1] : null };
}
function boardUrl35(slug) {
  return `https://join.com/companies/${slug}`;
}
function scriptJson(html, re) {
  const m = re.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}
function extractJoinCompanyId(html) {
  const candidates = [
    scriptJson(
      html,
      /<script[^>]+\bid=["']island-page-data["'][^>]*>([\s\S]*?)<\/script>/
    ),
    scriptJson(html, /<script[^>]+__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/)
  ];
  for (const data of candidates) {
    const d = data;
    const pageProps = d?.props?.pageProps ?? d;
    const id = (pageProps?.pageData ?? pageProps?.initialState)?.company?.id;
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}
function joinLocation(j) {
  const city = str(j.city?.cityName);
  const country = str(j.country?.name) || str(j.city?.countryName);
  if (j.workplaceType === "REMOTE") {
    const area = j.remoteType === "ANYWHERE" ? "worldwide" : j.remoteType === "REGION" ? str(j.remoteRegion?.name) : country;
    return area ? `Remote (${area})` : "Remote";
  }
  const here = [city, country].filter(Boolean).join(", ");
  if (j.workplaceType === "HYBRID") return here ? `${here} (hybrid)` : "Hybrid";
  return here || null;
}
function joinRole(j, slug) {
  const id = Number.isSafeInteger(j?.id) && j.id > 0 ? String(j.id) : "";
  const title = inlineText(j?.title);
  if (!id || !title) return null;
  return {
    externalRoleId: id,
    title,
    location: joinLocation(j),
    departments: [],
    absoluteUrl: `https://join.com/companies/${slug}/${id}`,
    jdText: htmlText(j.descriptionHtml),
    postedAt: dateOf(j.createdAt)
  };
}
async function fetchJobs35(slug) {
  if (!validSlug2(slug))
    throw new AtsFetchError(`join slug malformed: ${slug}`, VENDOR24);
  const html = await vendorText(VENDOR24, `https://join.com/companies/${slug}`, {
    label: `${slug} careers page`,
    headers: { accept: "text/html" }
  });
  const companyId = extractJoinCompanyId(html);
  if (!companyId)
    throw new AtsFetchError(
      `join: no company id on the ${slug} careers page`,
      VENDOR24
    );
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let pageCount = 1;
  for (let page = 1; page <= Math.min(pageCount, MAX_PAGES18); page++) {
    if (page > 1) await sleep2(250);
    const json = await vendorJson(VENDOR24, GRAPHQL, {
      label: `${slug} page ${page}`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operationName: "PublicJobsList",
        query: QUERY,
        variables: {
          input: {
            companyId,
            paginationPage: { page, pageSize: PAGE_SIZE16 },
            filters: {}
          }
        }
      })
    });
    if (Array.isArray(json?.errors) && json.errors.length) {
      throw new AtsFetchError(
        `join: ${slug} jobs query failed: ${str(json.errors[0]?.message).slice(0, 120) || "unknown"}`,
        VENDOR24
      );
    }
    const items = json?.data?.publicJobs?.items;
    const count = json?.data?.publicJobs?.pageInfo?.pageCount;
    if (!Array.isArray(items) || !Number.isInteger(count) || count < 0) {
      throw new AtsFetchError(
        `join: ${slug} jobs answer has no items or page count`,
        VENDOR24
      );
    }
    if (items.length > 0 && count < page) {
      throw new AtsFetchError(
        `join: ${slug} page ${page} has jobs but a page count of ${count}`,
        VENDOR24
      );
    }
    pageCount = count;
    for (const j of items) {
      const role = j && typeof j === "object" ? joinRole(j, slug) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
  }
  return pageCount > MAX_PAGES18 ? markTruncated(roles) : roles;
}
var joinAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["1komma5grad", "flinker"],
  vendor: VENDOR24,
  displayName: "JOIN",
  parseUrl: parseUrl33,
  fetchJobs: fetchJobs35,
  boardUrl: boardUrl35
};

// src/ats/homerun.ts
var VENDOR25 = "homerun";
var SLUG_RE6 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED18 = /* @__PURE__ */ new Set([
  "www",
  "feed",
  "app",
  "api",
  "help",
  "support",
  "status",
  "blog",
  "404",
  "static",
  "cdn"
]);
var MAX_ROLES24 = 1e3;
var validSlug3 = (s) => SLUG_RE6.test(s) && !RESERVED18.has(s);
function parseUrl34(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host === "feed.homerun.co") {
    const seg = url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
    return validSlug3(seg) ? { slug: seg, jobId: null } : null;
  }
  const m = host.match(/^([a-z0-9-]+)\.homerun\.co$/);
  if (!m || !validSlug3(m[1])) return null;
  return { slug: m[1], jobId: null };
}
function boardUrl36(slug) {
  return `https://${slug}.homerun.co/`;
}
function feedDate(v) {
  const naive = v.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/);
  if (!naive && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(
    v
  ))
    return null;
  const ms = Date.parse(naive ? `${naive[1]}T${naive[2]}Z` : v);
  return Number.isNaN(ms) ? null : new Date(ms);
}
function parseHomerunFeed(xml, slug) {
  if (typeof xml !== "string" || !/<feed\b/i.test(xml)) {
    throw new AtsFetchError(
      `homerun: ${slug} feed is not an Atom feed`,
      VENDOR25
    );
  }
  const { masked, parts } = maskCdata(xml);
  if (!/<\/feed\s*>/i.test(masked))
    throw new AtsFetchError(`homerun: ${slug} feed was cut short`, VENDOR25);
  const entries = blocks(masked, "entry");
  if (entries.length !== openCount(masked, "entry")) {
    throw new AtsFetchError(
      `homerun: ${slug} feed has an unclosed entry`,
      VENDOR25
    );
  }
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const e of entries) {
    const title = inlineText(tagText(e, parts, "title"));
    const href = /<link\b(?=[^>]*\brel=["']alternate["'])[^>]*\bhref=["']([^"']+)["']/i.exec(
      e
    )?.[1] ?? /<link\b[^>]*\bhref=["']([^"']+)["']/i.exec(e)?.[1];
    const link = httpsUrl(href ? tagText(`<x>${href}</x>`, parts, "x") : "");
    const rawId = tagText(e, parts, "id");
    const id = /^[A-Za-z0-9_-]{1,80}$/.test(rawId) ? rawId : link ?? "";
    if (!title || !link || !id || seen.has(id)) continue;
    seen.add(id);
    const loc = /<location\b[^>]*>([\s\S]*?)<\/location\s*>/i.exec(e)?.[1];
    const posted = feedDate(tagText(e, parts, "updated"));
    roles.push({
      externalRoleId: id,
      title,
      location: loc ? inlineText(tagText(loc, parts, "name")) || null : null,
      departments: [],
      absoluteUrl: link,
      jdText: htmlText(tagText(e, parts, "description")),
      postedAt: posted,
      ...posted ? { postedAtApproximate: true } : {}
    });
  }
  if (entries.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `homerun: ${slug} feed has entries but none could be read`,
      VENDOR25
    );
  }
  return roles;
}
async function fetchJobs36(slug) {
  if (!validSlug3(slug))
    throw new AtsFetchError(`homerun slug malformed: ${slug}`, VENDOR25);
  const xml = await vendorText(VENDOR25, `https://feed.homerun.co/${slug}`, {
    label: `${slug} feed`,
    headers: { accept: "application/atom+xml, application/xml" }
  });
  const roles = parseHomerunFeed(xml, slug);
  return roles.length > MAX_ROLES24 ? markTruncated(roles.slice(0, MAX_ROLES24)) : roles;
}
var homerunAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["2manydots", "51north"],
  vendor: VENDOR25,
  displayName: "Homerun",
  parseUrl: parseUrl34,
  fetchJobs: fetchJobs36,
  boardUrl: boardUrl36
};

// src/ats/taleez.ts
var VENDOR26 = "taleez";
var TENANT_RE8 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED19 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "api",
  "blog",
  "files",
  "static",
  "help",
  "aide",
  "status"
]);
var JOB_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
var APPLY = "https://taleez.com/apply/";
var MAX_ROLES25 = 1e3;
var COUNTRIES = {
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
  IE: "Ireland"
};
var validTenant7 = (t) => TENANT_RE8.test(t) && !RESERVED19.has(t);
function parseUrl35(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.taleez\.com$/);
  if (!m || !validTenant7(m[1])) return null;
  return { slug: m[1], jobId: null };
}
function boardUrl37(slug) {
  return `https://${slug}.taleez.com/`;
}
function taleezRole(j) {
  const id = idOf(j?.id);
  const title = inlineText(j?.label);
  const slug = str(j?.slug);
  if (!/^\d{1,15}$/.test(id) || !title || !JOB_SLUG_RE.test(slug)) return null;
  const l = j.location && typeof j.location === "object" ? j.location : null;
  const country = str(l?.country);
  const base2 = l ? place(l.city, l.region, COUNTRIES[country.toUpperCase()] ?? country) : "";
  const location = j.remote === true && !/remote/i.test(base2) ? place(base2, "Remote") : base2;
  return {
    externalRoleId: id,
    title,
    location: location || null,
    departments: [],
    absoluteUrl: APPLY + slug,
    jdText: "",
    postedAt: dateOf(j.creationDate) ?? dateOf(j.publishDate)
  };
}
async function fetchJobs37(slug) {
  if (!validTenant7(slug))
    throw new AtsFetchError(`taleez slug malformed: ${slug}`, VENDOR26);
  const json = await vendorJson(
    VENDOR26,
    `https://${slug}.taleez.com/api/careez`,
    {
      label: `${slug} careers site`
    }
  );
  if (!json || typeof json !== "object" || !Array.isArray(json.jobs)) {
    throw new AtsFetchError(`taleez: ${slug} answer has no jobs list`, VENDOR26);
  }
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const j of json.jobs) {
    const role = j && typeof j === "object" ? taleezRole(j) : null;
    if (!role || seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    roles.push(role);
    if (roles.length >= MAX_ROLES25) return markTruncated(roles);
  }
  return roles;
}
async function fetchRoleDetail11(absoluteUrl) {
  if (!absoluteUrl.startsWith(APPLY)) return null;
  const jobSlug = absoluteUrl.slice(APPLY.length);
  if (!JOB_SLUG_RE.test(jobSlug)) return null;
  try {
    const res = await vendorFetch(VENDOR26, APPLY + jobSlug, {
      label: `posting ${jobSlug}`,
      headers: { accept: "text/html" }
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var taleezAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["animalis", "liberty-rider"],
  vendor: VENDOR26,
  displayName: "Taleez",
  parseUrl: parseUrl35,
  fetchJobs: fetchJobs37,
  boardUrl: boardUrl37,
  fetchRoleDetail: fetchRoleDetail11
};

// src/ats/pinpoint.ts
var VENDOR27 = "pinpoint";
var SLUG_RE7 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED20 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "api",
  "help",
  "support",
  "status",
  "blog",
  "developers",
  "static"
]);
var DEMO_MARKER = "youtube.com/embed/https://www.youtube.com/embed/pFxm6fszrpw";
var MAX_ROLES26 = 2e3;
var validSlug4 = (s) => SLUG_RE7.test(s) && !RESERVED20.has(s);
function parseUrl36(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.pinpointhq\.com$/);
  if (!m || !validSlug4(m[1])) return null;
  const segs = url.pathname.split("/").filter(Boolean);
  const i = segs.indexOf("postings");
  const jobId = i >= 0 && /^[A-Za-z0-9-]{1,64}$/.test(segs[i + 1] ?? "") ? segs[i + 1] : null;
  return { slug: m[1], jobId };
}
function boardUrl38(slug) {
  return `https://${slug}.pinpointhq.com/`;
}
function pinpointRole(p, slug) {
  const id = idOf(p?.id);
  const title = inlineText(p?.title);
  if (!/^[1-9]\d{0,14}$/.test(id) || !title) return null;
  if (typeof p.description === "string" && p.description.includes(DEMO_MARKER))
    return null;
  let link = null;
  try {
    const u = new URL(str(p.url));
    if (u.protocol === "https:" && !u.username && !u.password && u.hostname.toLowerCase() === `${slug}.pinpointhq.com`) {
      link = u.href;
    }
  } catch {
    link = null;
  }
  if (!link) return null;
  const loc = p.location && typeof p.location === "object" ? p.location : null;
  const location = str(loc?.name) || place(loc?.city, loc?.province);
  const dept = p.job?.department;
  const department = str(dept) || str(dept?.name);
  return {
    externalRoleId: id,
    title,
    location: location || null,
    departments: department ? [department] : [],
    absoluteUrl: link,
    jdText: htmlText(p.description),
    postedAt: null
  };
}
async function fetchJobs38(slug) {
  if (!validSlug4(slug))
    throw new AtsFetchError(`pinpoint slug malformed: ${slug}`, VENDOR27);
  const json = await vendorJson(
    VENDOR27,
    `https://${slug}.pinpointhq.com/postings.json`,
    {
      label: `${slug} postings`
    }
  );
  if (!json || typeof json !== "object" || !Array.isArray(json.data)) {
    throw new AtsFetchError(
      `pinpoint: ${slug} answer has no postings list`,
      VENDOR27
    );
  }
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const p of json.data) {
    const role = p && typeof p === "object" ? pinpointRole(p, slug) : null;
    if (!role || seen.has(role.externalRoleId)) continue;
    seen.add(role.externalRoleId);
    roles.push(role);
    if (roles.length >= MAX_ROLES26) return markTruncated(roles);
  }
  return roles;
}
var pinpointAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["wisetechglobal", "singlestore"],
  vendor: VENDOR27,
  displayName: "Pinpoint",
  parseUrl: parseUrl36,
  fetchJobs: fetchJobs38,
  boardUrl: boardUrl38
};

// src/ats/factorial.ts
var VENDOR28 = "factorial";
var DOMAINS = [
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
  "factorialhr.pt"
].sort((a, b) => b.length - a.length);
var TENANT_RE9 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED21 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "api",
  "help",
  "blog",
  "status",
  "static"
]);
var POSTING_PATH_RE = /^\/job_posting\/[a-z0-9-]+\/?$/i;
var MAX_ROLES27 = 1e3;
function splitHost(hostname) {
  const host = hostname.toLowerCase();
  for (const domain of DOMAINS) {
    if (!host.endsWith(`.${domain}`)) continue;
    const tenant = host.slice(0, -(domain.length + 1));
    return TENANT_RE9.test(tenant) && !RESERVED21.has(tenant) ? { tenant, domain } : null;
  }
  return null;
}
function slugOf(hostname) {
  const s = splitHost(hostname);
  if (!s) return null;
  return `${s.tenant}.${s.domain === "factorialhr.com" ? "factorial.com" : s.domain}`;
}
function parseUrl37(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const slug = slugOf(url.hostname);
  if (!slug) return null;
  const job = POSTING_PATH_RE.test(url.pathname) ? /-(\d{1,15})\/?$/.exec(url.pathname) : null;
  return { slug, jobId: job ? job[1] : null };
}
function boardUrl39(slug) {
  return slugOf(slug) === slug ? `https://${slug}/` : "";
}
function attr(tag3, name) {
  const m = new RegExp(`\\s${name}=(?:'([^']*)'|"([^"]*)")`).exec(tag3);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : "";
}
function parseFactorialBoard(html, slug) {
  const tenant = splitHost(slug)?.tenant;
  if (!tenant)
    throw new AtsFetchError(`factorial slug malformed: ${slug}`, VENDOR28);
  const byUrl = /* @__PURE__ */ new Map();
  const groups = html.split(/data-target=['"]job-filters\.officeGroup['"]/);
  groups.forEach((group, i) => {
    const heading = i === 0 ? "" : inlineText(/<h3[^>]*>([\s\S]*?)<\/h3>/.exec(group)?.[1] ?? "");
    for (const card of group.split(/<li\s+class=['"]job-offer-item\b/).slice(1)) {
      const tag3 = card.slice(0, card.indexOf(">") + 1);
      let url;
      try {
        url = new URL(attr(tag3, "data-job-postings-url"));
      } catch {
        continue;
      }
      if (url.protocol !== "https:" || url.username || url.password || !POSTING_PATH_RE.test(url.pathname))
        continue;
      if (splitHost(url.hostname)?.tenant !== tenant) continue;
      const title = inlineText(
        /factorial__headingFontFamily[^>]*>([\s\S]*?)<\//.exec(card)?.[1] ?? ""
      );
      if (!title) continue;
      const office = heading || attr(tag3, "data-location-key").replace(/^city:/, "").trim();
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
            postedAt: null
          },
          offices: [],
          remote: false
        };
        byUrl.set(key, entry);
      }
      if (office && !entry.offices.includes(office)) entry.offices.push(office);
      entry.remote ||= attr(tag3, "data-is-remote") === "true";
    }
  });
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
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
      VENDOR28
    );
  }
  return roles;
}
async function fetchJobs39(slug) {
  if (slugOf(slug) !== slug)
    throw new AtsFetchError(`factorial slug malformed: ${slug}`, VENDOR28);
  const html = await vendorText(VENDOR28, `https://${slug}/`, {
    label: `${slug} board`,
    headers: { accept: "text/html" }
  });
  const roles = parseFactorialBoard(html, slug);
  return roles.length > MAX_ROLES27 ? markTruncated(roles.slice(0, MAX_ROLES27)) : roles;
}
var factorialAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["careers.factorial.com", "casafari.factorialhr.pt"],
  vendor: VENDOR28,
  displayName: "Factorial",
  parseUrl: parseUrl37,
  fetchJobs: fetchJobs39,
  boardUrl: boardUrl39
};

// src/ats/hirehive.ts
var VENDOR29 = "hirehive";
var SLUG_RE8 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED22 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "accounts",
  "apply",
  "api",
  "help",
  "status",
  "blog"
]);
var PAGE_SIZE17 = 100;
var MAX_PAGES19 = 20;
var validSlug5 = (s) => SLUG_RE8.test(s) && !RESERVED22.has(s);
var tenantHost = (host) => {
  const m = host.match(/^([a-z0-9-]+)\.hirehive\.com$/);
  return !!m && validSlug5(m[1]);
};
function parseUrl38(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.hirehive\.com$/);
  if (!m || !validSlug5(m[1])) return null;
  const job = url.pathname.match(/^\/job\/(\d{1,15})(?:\/|$)/);
  return { slug: m[1], jobId: job ? job[1] : null };
}
function boardUrl40(slug) {
  return `https://${slug}.hirehive.com/`;
}
function hirehiveLocation(item) {
  const text = str(item.location);
  const country = str(item.country?.name);
  if (!country) return text || null;
  if (!text) return country;
  const escaped = country.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}])${escaped}([^\\p{L}]|$)`, "iu").test(text) ? text : `${text}, ${country}`;
}
function hirehiveRole(item) {
  const title = inlineText(item?.title);
  let link = null;
  try {
    const u = new URL(str(item?.hosted_url));
    if (u.protocol === "https:" && !u.username && !u.password && !u.port && tenantHost(u.hostname.toLowerCase())) {
      link = u.href;
    }
  } catch {
    link = null;
  }
  if (!title || !link) return null;
  const rawId = idOf(item.id);
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(rawId) ? rawId : link;
  return {
    externalRoleId: id,
    title,
    location: hirehiveLocation(item),
    departments: [],
    absoluteUrl: link,
    jdText: htmlText(item.description?.html) || str(item.description?.text),
    postedAt: dateOf(item.published_date)
  };
}
async function fetchJobs40(slug) {
  if (!validSlug5(slug))
    throw new AtsFetchError(`hirehive slug malformed: ${slug}`, VENDOR29);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES19; page++) {
    if (page > 1) await sleep2(200);
    const json = await vendorJson(
      VENDOR29,
      `https://${slug}.hirehive.com/api/v2/jobs?page=${page}&page_size=${PAGE_SIZE17}`,
      { label: `${slug} page ${page}` }
    );
    if (!json || typeof json !== "object" || !Array.isArray(json.items)) {
      throw new AtsFetchError(
        `hirehive: ${slug} page ${page} has no items list`,
        VENDOR29
      );
    }
    for (const item of json.items) {
      const role = item && typeof item === "object" ? hirehiveRole(item) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
    if (json.meta?.has_next_page === false || json.items.length < PAGE_SIZE17)
      return roles;
  }
  return markTruncated(roles);
}
var hirehiveAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["amcsgroup", "mason-hayes-and-curran"],
  vendor: VENDOR29,
  displayName: "HireHive",
  parseUrl: parseUrl38,
  fetchJobs: fetchJobs40,
  boardUrl: boardUrl40
};

// src/ats/softgarden.ts
var VENDOR30 = "softgarden";
var SLUG_RE9 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED23 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "api",
  "help",
  "status",
  "blog",
  "static",
  "cdn",
  "certificate"
]);
var MAX_ROLES28 = 1e3;
var validSlug6 = (s) => SLUG_RE9.test(s) && !RESERVED23.has(s);
function parseUrl39(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.softgarden\.io$/);
  if (!m || !validSlug6(m[1])) return null;
  const job = url.pathname.match(/^\/job\/(\d{1,15})(?:\/|$)/);
  return { slug: m[1], jobId: job ? job[1] : null };
}
function boardUrl41(slug) {
  return `https://${slug}.softgarden.io/`;
}
function softgardenDate(raw) {
  const slash = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  const dot = raw.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/);
  const parts = slash ? [slash[1], slash[2], slash[3]] : dot ? [dot[2], dot[1], dot[3]] : null;
  if (!parts) return null;
  const [month, day] = [Number(parts[0]), Number(parts[1])];
  const year = parts[2].length === 2 ? 2e3 + Number(parts[2]) : Number(parts[2]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d : null;
}
function parseSoftgardenWidget(html, slug) {
  const widgetUrl = `https://${slug}.softgarden.io/de/widgets/jobs`;
  const host = `${slug}.softgarden.io`;
  const blocks2 = html.split(/<div\s+class=["']matchElement["']\s+id=["']job_id_/).slice(1);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const block of blocks2) {
    const id = /^(\d{1,15})["']/.exec(block)?.[1];
    if (!id || seen.has(id)) continue;
    const link = /<a\s[^>]*href=["']([^"']*\/job\/\d+[^"']*)["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      block
    );
    if (!link) continue;
    const title = inlineText(link[2]);
    let url;
    try {
      url = new URL(decodeEntities(link[1]), widgetUrl);
    } catch {
      continue;
    }
    if (!title || url.protocol !== "https:" || url.hostname.toLowerCase() !== host || url.username)
      continue;
    const cities = [
      ...block.matchAll(
        /class=["']location-view-item["'][^>]*>([\s\S]*?)<\/span>/gi
      )
    ].map((m) => inlineText(m[1]));
    const date = /class=["']matchValue date["'][^>]*>([\s\S]*?)<\/div>/i.exec(
      block
    )?.[1];
    seen.add(id);
    roles.push({
      externalRoleId: id,
      title,
      location: joinLocations(cities),
      departments: [],
      absoluteUrl: url.href,
      jdText: "",
      postedAt: date ? softgardenDate(inlineText(date)) : null
    });
  }
  if (blocks2.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `softgarden: ${slug} widget lists postings but none could be read`,
      VENDOR30
    );
  }
  return roles;
}
async function fetchJobs41(slug) {
  if (!validSlug6(slug))
    throw new AtsFetchError(`softgarden slug malformed: ${slug}`, VENDOR30);
  const html = await vendorText(
    VENDOR30,
    `https://${slug}.softgarden.io/de/widgets/jobs`,
    {
      label: `${slug} job widget`,
      headers: { accept: "text/html" }
    }
  );
  if (!/<\/html\s*>/i.test(html)) {
    throw new AtsFetchError(
      `softgarden: ${slug} job widget page was cut short`,
      VENDOR30
    );
  }
  const roles = parseSoftgardenWidget(html, slug);
  return roles.length > MAX_ROLES28 ? markTruncated(roles.slice(0, MAX_ROLES28)) : roles;
}
var softgardenAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["renk-group", "infodas"],
  vendor: VENDOR30,
  displayName: "softgarden",
  parseUrl: parseUrl39,
  fetchJobs: fetchJobs41,
  boardUrl: boardUrl41
};

// src/ats/varbi.ts
var VENDOR31 = "varbi";
var SLUG_RE10 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED24 = /* @__PURE__ */ new Set([
  "www",
  "app",
  "api",
  "help",
  "status",
  "blog",
  "static",
  "cdn"
]);
var MAX_ROLES29 = 2e3;
var validSlug7 = (s) => SLUG_RE10.test(s) && !RESERVED24.has(s);
function parseUrl40(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.varbi\.com$/);
  if (!m || !validSlug7(m[1])) return null;
  const job = /\/what:job\/jobID:(\d{1,15})\/?$/.exec(url.pathname);
  return { slug: m[1], jobId: job ? job[1] : null };
}
function boardUrl42(slug) {
  return `https://${slug}.varbi.com/`;
}
function parseVarbiFeed(xml, slug) {
  const body = typeof xml === "string" ? xml.replace(/^﻿/, "") : "";
  const { masked, parts } = maskCdata(body);
  if (!/<rss\b/i.test(masked) || !/<channel\b/i.test(masked)) {
    throw new AtsFetchError(`varbi: ${slug} feed is not an RSS feed`, VENDOR31);
  }
  if (!/<\/rss\s*>/i.test(masked))
    throw new AtsFetchError(`varbi: ${slug} feed was cut short`, VENDOR31);
  const items = blocks(masked, "item");
  if (items.length !== openCount(masked, "item")) {
    throw new AtsFetchError(`varbi: ${slug} feed has an unclosed item`, VENDOR31);
  }
  const linkRe = new RegExp(
    `^https://${slug}\\.varbi\\.com/(?:en|se|sv|no|fi|da|nl)/what:job/jobID:(\\d{1,15})/?$`
  );
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const item of items) {
    const link = tagText(item, parts, "link");
    const id = linkRe.exec(link)?.[1];
    const title = inlineText(tagText(item, parts, "title"));
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    roles.push({
      externalRoleId: id,
      title,
      location: null,
      departments: [],
      absoluteUrl: link,
      jdText: "",
      postedAt: dateOf(tagText(item, parts, "pubDate"))
    });
  }
  if (items.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `varbi: ${slug} feed has items but none could be read`,
      VENDOR31
    );
  }
  return roles;
}
async function fetchJobs42(slug) {
  if (!validSlug7(slug))
    throw new AtsFetchError(`varbi slug malformed: ${slug}`, VENDOR31);
  const xml = await vendorText(
    VENDOR31,
    `https://${slug}.varbi.com/what:rssfeed/`,
    {
      label: `${slug} feed`,
      headers: { accept: "application/rss+xml, application/xml" }
    }
  );
  const roles = parseVarbiFeed(xml, slug);
  return roles.length > MAX_ROLES29 ? markTruncated(roles.slice(0, MAX_ROLES29)) : roles;
}
var varbiAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["ki", "lu"],
  vendor: VENDOR31,
  displayName: "Varbi",
  parseUrl: parseUrl40,
  fetchJobs: fetchJobs42,
  boardUrl: boardUrl42
};

// src/ats/neogov.ts
var VENDOR32 = "neogov";
var SITES = ["governmentjobs", "schooljobs"];
var SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
var PAGE_SIZE18 = 10;
var MAX_PAGES20 = 40;
var PAGE_DELAY_MS4 = 200;
var isSite = (s) => SITES.includes(s);
var originOf = (site) => `https://www.${site}.com`;
function siteOfHost(host) {
  const h = host.toLowerCase().replace(/^www\./, "");
  const m = h.match(/^(governmentjobs|schooljobs)\.com$/);
  return m && isSite(m[1]) ? m[1] : null;
}
function neogovTarget(slug) {
  const [site, agency, folder = "", ...rest] = slug.split("/");
  if (rest.length || !isSite(site) || !SEGMENT_RE.test(agency ?? "")) return null;
  if (agency === "home" || folder && (!SEGMENT_RE.test(folder) || folder === "jobs"))
    return null;
  return { site, agency, folder };
}
var slugOf2 = (t) => [t.site, t.agency, t.folder].filter(Boolean).join("/");
function parseUrl41(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const site = siteOfHost(url.hostname);
  if (!site) return null;
  const segs = url.pathname.split("/").filter(Boolean).map((s) => s.toLowerCase());
  if (segs[0] !== "careers") return null;
  const agency = segs[1] ?? "";
  const folder = segs[2] && segs[2] !== "jobs" ? segs[2] : "";
  const jobsAt = segs.indexOf("jobs", 2);
  const id = jobsAt > 0 ? segs[jobsAt + 1] : void 0;
  const target = neogovTarget(slugOf2({ site, agency, folder }));
  if (!target) return null;
  return {
    slug: slugOf2(target),
    jobId: id && /^\d{1,12}$/.test(id) ? id : null
  };
}
function boardUrl43(slug) {
  const t = neogovTarget(slug);
  return t ? `${originOf(t.site)}/careers/${t.agency}${t.folder ? `/${t.folder}` : ""}` : "";
}
function pageUrl(t, page) {
  const q = new URLSearchParams({ agency: t.agency });
  if (t.folder) q.set("departmentFolder", t.folder);
  q.set("sort", "PostingDate");
  q.set("isDescendingSort", "true");
  q.set("page", String(page));
  return `${originOf(t.site)}/careers/home/index?${q}`;
}
var JOB_PATH_RE = /^\/careers\/[a-z0-9_-]+\/(?:[a-z0-9_-]+\/)?jobs\/(\d{1,12})(?:\/|$)/i;
function parseNeogovPage(html, site) {
  const origin9 = originOf(site);
  const items = html.split(/<li\s+class=["']list-item["']/i).slice(1);
  if (items.length === 0) {
    if (/jobs-not-found-container|search-results-listing-container/.test(html))
      return { roles: [], cards: 0 };
    throw new AtsFetchError(
      "neogov: answer is not a NEOGOV job list",
      VENDOR32
    );
  }
  const roles = [];
  for (const item of items) {
    const a = /<a\s[^>]*class=["'][^"']*\bitem-details-link\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      item
    );
    if (!a) continue;
    const href = /\shref=["']([^"']+)["']/i.exec(a[0])?.[1];
    if (!href) continue;
    let url;
    try {
      url = new URL(decodeEntities(href), origin9);
    } catch {
      continue;
    }
    const id = url.origin === origin9 ? JOB_PATH_RE.exec(url.pathname)?.[1] : void 0;
    const title = inlineText(a[1]);
    if (!id || !title) continue;
    url.hash = "";
    url.search = "";
    const meta = /<ul\s+class=["']list-meta["'][^>]*>([\s\S]*?)<\/ul>/i.exec(item)?.[1] ?? "";
    const location = inlineText(/<li[^>]*>([\s\S]*?)<\/li>/i.exec(meta)?.[1] ?? "");
    roles.push({
      externalRoleId: id,
      title,
      location: location || null,
      departments: [],
      absoluteUrl: url.href,
      jdText: "",
      postedAt: null
    });
  }
  if (roles.length === 0) {
    throw new AtsFetchError(
      "neogov: list page has postings but none could be read",
      VENDOR32
    );
  }
  return { roles, cards: items.length };
}
async function fetchJobs43(slug) {
  const t = neogovTarget(slug);
  if (!t) throw new AtsFetchError(`neogov slug malformed: ${slug}`, VENDOR32);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES20; page++) {
    if (page > 1) await sleep2(PAGE_DELAY_MS4);
    const html = await vendorText(VENDOR32, pageUrl(t, page), {
      label: `${slug} page ${page}`,
      headers: { accept: "text/html", "x-requested-with": "XMLHttpRequest" }
    });
    const { roles: found, cards: cards2 } = parseNeogovPage(html, t.site);
    let fresh = 0;
    for (const r of found) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      fresh++;
    }
    if (cards2 < PAGE_SIZE18 || fresh === 0) return roles;
  }
  return markTruncated(roles);
}
async function fetchRoleDetail12(absoluteUrl) {
  let url;
  try {
    url = new URL(absoluteUrl);
  } catch {
    return null;
  }
  const site = siteOfHost(url.hostname);
  if (!site || url.protocol !== "https:" || !JOB_PATH_RE.test(url.pathname))
    return null;
  try {
    const res = await vendorFetch(VENDOR32, `${originOf(site)}${url.pathname}`, {
      label: "posting",
      headers: { accept: "text/html" }
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var neogovAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["schooljobs/clarkcollege/facultypositions", "governmentjobs/sandiego"],
  vendor: VENDOR32,
  displayName: "NEOGOV",
  parseUrl: parseUrl41,
  fetchJobs: fetchJobs43,
  boardUrl: boardUrl43,
  fetchRoleDetail: fetchRoleDetail12
};

// src/ats/applitrack.ts
var VENDOR33 = "applitrack";
var SLUG_RE11 = /^[a-z0-9][a-z0-9_-]{0,63}$/;
var RESERVED25 = /* @__PURE__ */ new Set(["olauserdocs", "onlineapp"]);
var MAX_ROLES30 = 1e3;
var validSlug8 = (s) => SLUG_RE11.test(s) && !RESERVED25.has(s);
var baseOf = (slug) => `https://www.applitrack.com/${slug}/onlineapp`;
function parseUrl42(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "www.applitrack.com" && host !== "applitrack.com") return null;
  const slug = (url.pathname.split("/").filter(Boolean)[0] ?? "").toLowerCase();
  if (!validSlug8(slug)) return null;
  const id = url.searchParams.get("AppliTrackJobId") ?? url.searchParams.get("applitrackjobid");
  return { slug, jobId: id && /^\d{1,10}$/.test(id) ? id : null };
}
function boardUrl44(slug) {
  return validSlug8(slug) ? `${baseOf(slug)}/default.aspx` : "";
}
var postingUrl5 = (slug, id) => `${baseOf(slug)}/default.aspx?AppliTrackJobId=${id}&AppliTrackLayoutMode=detail&AppliTrackViewPosting=1`;
var clean = (s) => s.replace(/�/g, "");
function applitrackDate(raw) {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [month, day, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d : null;
}
function parseApplitrackOutput(body, slug) {
  if (!body.trim()) return [];
  if (!body.includes("function applyFor")) {
    throw new AtsFetchError(
      `applitrack: ${slug} answer is not an AppliTrack job list`,
      VENDOR33
    );
  }
  const html = clean(body.replace(/\\'/g, "'").replace(/\\"/g, '"'));
  const blocks2 = html.split(/<table\s+class=['"]title['"]/i).slice(1);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const block of blocks2) {
    const id = /JobID:\s*(\d{1,10})\b/i.exec(block)?.[1];
    const title = inlineText(
      /<td\s+id=['"]wrapword['"][^>]*>([\s\S]*?)<\/td>/i.exec(block)?.[1] ?? ""
    );
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const field2 = (name) => inlineText(
      new RegExp(
        `${name}:\\s*</span>[\\s\\S]*?<span\\s+class=['"]normal['"][^>]*>([\\s\\S]*?)</span>`,
        "i"
      ).exec(block)?.[1] ?? ""
    );
    const bodyHtml = block.replace(/^[\s\S]*?<\/table>/i, "").replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ");
    roles.push({
      externalRoleId: id,
      title,
      location: field2("Location") || null,
      departments: [field2("Position Type")].filter(Boolean),
      absoluteUrl: postingUrl5(slug, id),
      jdText: htmlText(bodyHtml),
      postedAt: applitrackDate(field2("Date Posted"))
    });
  }
  if (blocks2.length > 0 && roles.length === 0) {
    throw new AtsFetchError(
      `applitrack: ${slug} list has postings but none could be read`,
      VENDOR33
    );
  }
  return roles;
}
async function fetchJobs44(slug) {
  if (!validSlug8(slug))
    throw new AtsFetchError(`applitrack slug malformed: ${slug}`, VENDOR33);
  const body = await vendorText(
    VENDOR33,
    `${baseOf(slug)}/jobpostings/Output.asp?all=1`,
    { label: `${slug} job list`, headers: { accept: "text/html, */*" } }
  );
  const roles = parseApplitrackOutput(body, slug);
  return roles.length > MAX_ROLES30 ? markTruncated(roles.slice(0, MAX_ROLES30)) : roles;
}
var applitrackAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["camas", "d233"],
  vendor: VENDOR33,
  displayName: "Frontline AppliTrack",
  parseUrl: parseUrl42,
  fetchJobs: fetchJobs44,
  boardUrl: boardUrl44
};

// src/ats/pageup.ts
var VENDOR34 = "pageup";
var ORIGIN = "https://careers.pageuppeople.com";
var HOST4 = "careers.pageuppeople.com";
var SLUG_RE12 = /^(\d{1,8})\/([a-z0-9_-]{1,32})\/([a-z]{2,3}(?:-[a-z0-9]{1,8})?)$/;
var PAGE_SIZE19 = 100;
var MAX_PAGES21 = 20;
var PAGE_DELAY_MS5 = 250;
function pageupTenant(slug) {
  const m = SLUG_RE12.exec(slug);
  return m ? { tenant: m[1], site: m[2], lang: m[3] } : null;
}
var prefix = (t) => `${ORIGIN}/${t.tenant}/${t.site}/${t.lang}`;
function parseUrl43(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST4) return null;
  const segs = url.pathname.split("/").filter(Boolean).map((s) => s.toLowerCase());
  const slug = segs.slice(0, 3).join("/");
  if (!pageupTenant(slug)) return null;
  const id = segs[3] === "job" && /^\d{1,12}$/.test(segs[4] ?? "") ? segs[4] : null;
  return { slug, jobId: id };
}
function boardUrl45(slug) {
  const t = pageupTenant(slug);
  return t ? `${prefix(t)}/listing/` : "";
}
function parsePageupListing(html, t) {
  const open = /<tbody\b[^<>]*\bid=["']search-results-content["'][^<>]*>/i.exec(html);
  if (!open) {
    throw new AtsFetchError(
      `pageup: ${t.tenant} listing has no results table`,
      VENDOR34
    );
  }
  const start = open.index + open[0].length;
  const close = html.slice(start).search(/<\/tbody\s*>/i);
  const end = close === -1 ? html.length : start + close;
  const body = html.slice(start, end).replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  let links = 0;
  for (const m of body.matchAll(/<a\b([^<>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = m[1];
    const cls = /(?:^|\s)class=["']([^"'<>]*)["']/i.exec(attrs)?.[1] ?? "";
    if (!cls.split(/\s+/).includes("job-link")) continue;
    links++;
    const href = /(?:^|\s)href=["']([^"'<>]*)["']/i.exec(attrs)?.[1];
    if (!href) continue;
    let url;
    try {
      url = new URL(decodeEntities(href), ORIGIN);
    } catch {
      continue;
    }
    const p = url.origin === ORIGIN ? /^\/(\d+)\/([A-Za-z0-9_-]+)\/[^/]+\/job\/(\d{1,12})(?:\/|$)/.exec(url.pathname) : null;
    if (!p || p[1] !== t.tenant || p[2].toLowerCase() !== t.site) continue;
    const title = inlineText(m[2]);
    if (!title || seen.has(p[3])) continue;
    seen.add(p[3]);
    roles.push({
      externalRoleId: p[3],
      title,
      location: null,
      departments: [],
      // Rebuilt from the id alone: the slug after it follows the title.
      absoluteUrl: `${prefix(t)}/job/${p[3]}`,
      jdText: "",
      postedAt: null
    });
  }
  if (roles.length === 0 && (links > 0 || /\/job\/\d/.test(body))) {
    throw new AtsFetchError(
      `pageup: ${t.tenant} listing has postings but none could be read`,
      VENDOR34
    );
  }
  const tail = html.slice(end);
  const hasMore = /<a\b[^<>]*class=["'][^"'<>]*\bmore-link\b/i.test(tail);
  return { roles, links, hasMore };
}
async function fetchJobs45(slug) {
  const t = pageupTenant(slug);
  if (!t) throw new AtsFetchError(`pageup slug malformed: ${slug}`, VENDOR34);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES21; page++) {
    if (page > 1) await sleep2(PAGE_DELAY_MS5);
    const html = await vendorText(
      VENDOR34,
      `${prefix(t)}/listing/?page=${page}&page-items=${PAGE_SIZE19}`,
      { label: `${slug} page ${page}`, headers: { accept: "text/html" } }
    );
    const parsed = parsePageupListing(html, t);
    let fresh = 0;
    for (const r of parsed.roles) {
      if (seen.has(r.externalRoleId)) continue;
      seen.add(r.externalRoleId);
      roles.push(r);
      fresh++;
    }
    if (fresh === 0 || !parsed.hasMore && parsed.links < PAGE_SIZE19) return roles;
  }
  return markTruncated(roles);
}
async function fetchRoleDetail13(absoluteUrl) {
  const parts = parseUrl43(absoluteUrl);
  const t = parts ? pageupTenant(parts.slug) : null;
  if (!t || !parts?.jobId) return null;
  try {
    const res = await vendorFetch(VENDOR34, `${prefix(t)}/job/${parts.jobId}`, {
      label: "posting",
      headers: { accept: "text/html" }
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var pageupAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["932/cw/en", "1216/cw/en-us"],
  vendor: VENDOR34,
  displayName: "PageUp",
  parseUrl: parseUrl43,
  fetchJobs: fetchJobs45,
  boardUrl: boardUrl45,
  fetchRoleDetail: fetchRoleDetail13
};

// src/ats/darwinbox.ts
var VENDOR35 = "darwinbox";
var SLUG_RE13 = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.(in|com)\/([A-Za-z0-9_-]{1,40})$/;
var RESERVED26 = /* @__PURE__ */ new Set(["www", "app", "api", "help", "blog", "status", "explore"]);
var ID_RE4 = /^[A-Za-z0-9_-]{1,64}$/;
var PAGE_SIZE20 = 50;
var MAX_PAGES22 = 20;
var PAGE_DELAY_MS6 = 200;
function darwinboxBoard(slug) {
  const m = SLUG_RE13.exec(slug);
  if (!m || RESERVED26.has(m[1])) return null;
  return { host: `${m[1]}.darwinbox.${m[2]}`, companyId: m[3] };
}
function parseUrl44(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.darwinbox\.(in|com)$/);
  const path = url.pathname.match(/^\/ms\/candidatev2\/([A-Za-z0-9_-]{1,40})\/careers(?:\/|$)/);
  if (!host || !path) return null;
  const slug = `${host[1]}.${host[2]}/${path[1]}`;
  if (!darwinboxBoard(slug)) return null;
  const job = url.pathname.match(/\/jobDetails\/([A-Za-z0-9_-]{1,64})(?:\/|$)/i);
  return { slug, jobId: job ? job[1] : null };
}
function boardUrl46(slug) {
  const b = darwinboxBoard(slug);
  return b ? `https://${b.host}/ms/candidatev2/${b.companyId}/careers/allJobs` : "";
}
function darwinboxRole(row, b) {
  const id = idOf(row?.id);
  const title = inlineText(row?.title);
  if (!ID_RE4.test(id) || !title) return null;
  const tips = Array.isArray(row.tool_tip_locations) ? row.tool_tip_locations : [];
  const places = (tips.length ? tips : [row.locations]).map((l) => inlineText(l).replace(/ ,/g, ",")).filter(Boolean);
  const posted = dateOf(row.posted_on) ?? dateOf(row.created_on);
  return {
    externalRoleId: id,
    title,
    location: joinLocations([...new Set(places)]),
    departments: [inlineText(row.department)].filter(Boolean),
    absoluteUrl: `https://${b.host}/ms/candidatev2/${b.companyId}/careers/jobDetails/${id}`,
    jdText: htmlText(row.jd),
    postedAt: posted && !Number.isNaN(posted.getTime()) ? posted : null
  };
}
async function fetchJobs46(slug) {
  const b = darwinboxBoard(slug);
  if (!b) throw new AtsFetchError(`darwinbox slug malformed: ${slug}`, VENDOR35);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 1; page <= MAX_PAGES22; page++) {
    if (page > 1) await sleep2(PAGE_DELAY_MS6);
    const json = await vendorJson(
      VENDOR35,
      `https://${b.host}/ms/candidateapi/job/alljobs?companyId=${encodeURIComponent(b.companyId)}`,
      {
        label: `${slug} page ${page}`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyId: b.companyId,
          page,
          sort_option: "new",
          limit: PAGE_SIZE20
        })
      }
    );
    if (json?.status !== "success" || !Array.isArray(json.data)) {
      throw new AtsFetchError(
        `darwinbox: ${slug} page ${page} is not a job list`,
        VENDOR35
      );
    }
    for (const row of json.data) {
      const role = row && typeof row === "object" ? darwinboxRole(row, b) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
    if (json.data.length < PAGE_SIZE20) return roles;
  }
  return markTruncated(roles);
}
var darwinboxAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["myjsw.in/main", "1mg.in/main"],
  vendor: VENDOR35,
  displayName: "Darwinbox",
  parseUrl: parseUrl44,
  fetchJobs: fetchJobs46,
  boardUrl: boardUrl46
};

// src/ats/hiringroom.ts
var VENDOR36 = "hiringroom";
var SLUG_RE14 = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
var RESERVED27 = /* @__PURE__ */ new Set([
  "www",
  "api",
  "app",
  "apps",
  "help",
  "blog",
  "status",
  "static",
  "cdn",
  "mail",
  "support",
  "docs",
  "login",
  "admin"
]);
var ID_RE5 = /^[a-f0-9]{6,64}$/i;
var VACANCY_PATH_RE = /^\/jobs\/get_vacancy\/([a-f0-9]{6,64})\/?$/i;
function slugOk(slug) {
  return SLUG_RE14.test(slug) && !RESERVED27.has(slug);
}
var origin8 = (slug) => `https://${slug}.hiringroom.com`;
var postingUrl6 = (slug, id) => `${origin8(slug)}/jobs/get_vacancy/${id.toLowerCase()}`;
function parseUrl45(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = url.hostname.toLowerCase().match(/^([a-z0-9-]+)\.hiringroom\.com$/);
  if (!m || !slugOk(m[1])) return null;
  const path = url.pathname;
  if (!(path === "/" || /^\/(?:portal\/)?jobs(?:\/|$)/i.test(path))) return null;
  const job = path.match(VACANCY_PATH_RE);
  return { slug: m[1], jobId: job ? job[1].toLowerCase() : null };
}
function boardUrl47(slug) {
  return slugOk(slug) ? `${origin8(slug)}/portal/jobs` : "";
}
function vacancyId(href, slug) {
  if (typeof href !== "string" || !href.trim()) return null;
  let u;
  try {
    u = new URL(decodeEntities(href.trim()), `${origin8(slug)}/`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname.toLowerCase() !== `${slug}.hiringroom.com`) {
    return null;
  }
  const m = u.pathname.match(VACANCY_PATH_RE);
  return m ? m[1].toLowerCase() : null;
}
function ldBlocks(html) {
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi;
  const out = [];
  for (const m of html.matchAll(re)) {
    try {
      out.push(JSON.parse(m[1]));
    } catch {
    }
  }
  return out;
}
function typeIs(o, t) {
  const type = o["@type"];
  return type === t || Array.isArray(type) && type.includes(t);
}
function findItemList(node, depth = 0) {
  if (depth > 5 || !node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findItemList(n, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const o = node;
  if (typeIs(o, "ItemList")) return o;
  return o["@graph"] ? findItemList(o["@graph"], depth + 1) : null;
}
function addressOf(loc) {
  const first = Array.isArray(loc) ? loc[0] : loc;
  if (!first || typeof first !== "object") return "";
  const addr = first.address;
  if (typeof addr === "string") return inlineText(addr);
  if (!addr || typeof addr !== "object") return "";
  const a = addr;
  const country = a.addressCountry && typeof a.addressCountry === "object" ? a.addressCountry.name : a.addressCountry;
  return place(a.addressLocality, a.addressRegion, country);
}
function parseHiringroomPortal(html, slug) {
  let list = null;
  for (const block of ldBlocks(html)) {
    list = findItemList(block);
    if (list) break;
  }
  if (!list) return null;
  const items = Array.isArray(list.itemListElement) ? list.itemListElement : [];
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (const el of items) {
    if (!el || typeof el !== "object") continue;
    const e = el;
    const posting = e.item && typeof e.item === "object" ? e.item : e;
    if (!typeIs(posting, "JobPosting")) continue;
    const id = vacancyId(posting.url ?? e.url, slug);
    const title = inlineText(posting.title ?? posting.name);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const date = dateOf(posting.datePosted);
    roles.push({
      externalRoleId: id,
      title,
      location: addressOf(posting.jobLocation) || null,
      departments: [],
      absoluteUrl: postingUrl6(slug, id),
      jdText: htmlText(posting.description),
      postedAt: date && !Number.isNaN(date.getTime()) ? date : null
    });
  }
  return roles;
}
function parseHiringroomLegacy(html, slug) {
  const anchor = /<a\b[^>]*\bhref\s*=\s*["']([^"']*\/jobs\/get_vacancy\/[^"']*)["'][^>]*>/gi;
  const hits = [...html.matchAll(anchor)];
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  hits.forEach((m, i) => {
    const id = vacancyId(m[1], slug);
    if (!id || seen.has(id)) return;
    const end = i + 1 < hits.length ? hits[i + 1].index : m.index + 4e3;
    const card = html.slice(m.index, end);
    const title = inlineText(
      card.match(/<h4\b[^>]*class\s*=\s*["'][^"']*name__vacancy[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i)?.[1]
    );
    if (!title) return;
    seen.add(id);
    const loc = inlineText(
      card.match(/hr-Location-pin[^>]*>(?:\s*<\/i>)?([\s\S]*?)<\/(?:span|p|div|li|small)>/i)?.[1]
    );
    roles.push({
      externalRoleId: id,
      title,
      location: loc || null,
      departments: [],
      absoluteUrl: postingUrl6(slug, id),
      jdText: "",
      postedAt: null
    });
  });
  if (!roles.length) {
    throw new AtsFetchError(`hiringroom: ${slug} /jobs shows no vacancy cards`, VENDOR36);
  }
  return roles;
}
async function fetchJobs47(slug) {
  if (!slugOk(slug)) throw new AtsFetchError(`hiringroom slug malformed: ${slug}`, VENDOR36);
  let portal = null;
  try {
    const html = await vendorText(VENDOR36, `${origin8(slug)}/portal/jobs`, {
      label: `${slug} portal`,
      headers: { accept: "text/html" }
    });
    portal = parseHiringroomPortal(html, slug);
  } catch {
  }
  if (portal) return portal;
  const legacy = await vendorText(VENDOR36, `${origin8(slug)}/jobs`, {
    label: `${slug} jobs`,
    headers: { accept: "text/html" }
  });
  return parseHiringroomLegacy(legacy, slug);
}
async function fetchRoleDetail14(absoluteUrl) {
  const parts = parseUrl45(absoluteUrl);
  if (!parts?.jobId || !ID_RE5.test(parts.jobId)) return null;
  try {
    const res = await vendorFetch(VENDOR36, postingUrl6(parts.slug, parts.jobId), {
      label: "posting",
      headers: { accept: "text/html" }
    });
    const jdText = jsonLdJobDescription(await res.text());
    return jdText ? { jdText } : null;
  } catch {
    return null;
  }
}
var hiringroomAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["vangwe", "pampatalents"],
  vendor: VENDOR36,
  displayName: "HiringRoom",
  parseUrl: parseUrl45,
  fetchJobs: fetchJobs47,
  boardUrl: boardUrl47,
  fetchRoleDetail: fetchRoleDetail14
};

// src/ats/mokahr.ts
var VENDOR37 = "mokahr";
var HOST5 = "app.mokahr.com";
var SLUG_RE15 = /^(social-recruitment|campus-recruitment|apply)\/([A-Za-z0-9_-]{1,64})\/([1-9][0-9]{0,9})$/;
var ROBOTS_EXCLUDED = /* @__PURE__ */ new Set(["lingjuninvest/46355", "shopee/74378"]);
var ID_RE6 = /^[A-Za-z0-9_-]{1,64}$/;
var PAGE_SIZE21 = 50;
var MAX_PAGES23 = 20;
var PAGE_DELAY_MS7 = 400;
var IV = "de7c21ed8d6f50fe";
function mokahrBoard(slug) {
  const m = SLUG_RE15.exec(slug);
  if (!m || ROBOTS_EXCLUDED.has(`${m[2].toLowerCase()}/${m[3]}`)) return null;
  return { kind: m[1], orgId: m[2], siteId: Number(m[3]) };
}
var siteUrl = (b) => `https://${HOST5}/${b.kind}/${b.orgId}/${b.siteId}`;
function parseUrl46(raw) {
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.hostname.toLowerCase() !== HOST5) return null;
  const m = url.pathname.match(
    /^\/(social-recruitment|campus-recruitment|apply)\/([A-Za-z0-9_-]{1,64})\/([1-9][0-9]{0,9})\/?$/
  );
  if (!m) return null;
  const slug = `${m[1]}/${m[2]}/${m[3]}`;
  if (!mokahrBoard(slug)) return null;
  const job = url.hash.match(/^#\/job\/([^/?#]{1,200})/);
  let jobId = null;
  if (job) {
    try {
      const id = decodeURIComponent(job[1]);
      jobId = ID_RE6.test(id) ? id : null;
    } catch {
      jobId = null;
    }
  }
  return { slug, jobId };
}
function boardUrl48(slug) {
  const b = mokahrBoard(slug);
  return b ? siteUrl(b) : "";
}
function fromBase64(s) {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function mokahrUnwrap(data, key) {
  if (typeof data !== "string" || typeof key !== "string") {
    throw new AtsFetchError("mokahr: answer has no wrapped data", VENDOR37);
  }
  const keyBytes = new TextEncoder().encode(key);
  if (keyBytes.length !== 16) {
    throw new AtsFetchError("mokahr: answer key is not 16 bytes", VENDOR37);
  }
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, [
      "decrypt"
    ]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: new TextEncoder().encode(IV) },
      cryptoKey,
      fromBase64(data)
    );
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new AtsFetchError("mokahr: could not unwrap the answer", VENDOR37);
  }
}
function mokahrRole(row, b) {
  const id = idOf(row?.id);
  const title = inlineText(row?.title);
  if (!ID_RE6.test(id) || !title) return null;
  const places = (Array.isArray(row.locations) ? row.locations : []).map(
    (l) => l && typeof l === "object" ? [inlineText(l.provinceName), inlineText(l.cityName)].filter((p, i, all) => p && all.indexOf(p) === i).join(" ") : ""
  );
  const dept = row.department && typeof row.department === "object" ? inlineText(row.department.name) : "";
  const created = typeof row.createdAt === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(row.createdAt.trim()) ? new Date(row.createdAt.trim()) : null;
  return {
    externalRoleId: id,
    title,
    location: joinLocations(places),
    departments: dept ? [dept] : [],
    absoluteUrl: `${siteUrl(b)}#/job/${encodeURIComponent(id)}`,
    jdText: htmlText(row.jobDescription),
    postedAt: created && !Number.isNaN(created.getTime()) ? created : null
  };
}
async function fetchJobs48(slug) {
  const b = mokahrBoard(slug);
  if (!b) throw new AtsFetchError(`mokahr slug malformed or excluded: ${slug}`, VENDOR37);
  const roles = [];
  const seen = /* @__PURE__ */ new Set();
  for (let page = 0; page < MAX_PAGES23; page++) {
    if (page > 0) await sleep2(PAGE_DELAY_MS7);
    const wrapped = await vendorJson(
      VENDOR37,
      `https://${HOST5}/api/outer/ats-apply/website/jobs/v2`,
      {
        label: `${slug} page ${page + 1}`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          siteId: b.siteId,
          orgId: b.orgId,
          locale: "zh-CN",
          limit: PAGE_SIZE21,
          offset: page * PAGE_SIZE21
        })
      }
    );
    const plain = await mokahrUnwrap(wrapped?.data, wrapped?.necromancer);
    const jobs = plain?.data?.jobs;
    if (plain?.success !== true || !Array.isArray(jobs)) {
      throw new AtsFetchError(`mokahr: ${slug} page ${page + 1} is not a job list`, VENDOR37);
    }
    for (const row of jobs) {
      const role = row && typeof row === "object" ? mokahrRole(row, b) : null;
      if (!role || seen.has(role.externalRoleId)) continue;
      seen.add(role.externalRoleId);
      roles.push(role);
    }
    if (jobs.length < PAGE_SIZE21) return roles;
  }
  return markTruncated(roles);
}
var mokahrAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["social-recruitment/high-flyer/140576", "apply/moonshot/148506"],
  vendor: VENDOR37,
  displayName: "MokaHR",
  parseUrl: parseUrl46,
  fetchJobs: fetchJobs48,
  boardUrl: boardUrl48
};

// src/ats/registry.ts
var adapters = [
  greenhouseAdapter,
  leverAdapter,
  ashbyAdapter,
  smartrecruitersAdapter,
  workableAdapter,
  workdayAdapter,
  gemAdapter,
  ripplingAdapter,
  teamtailorAdapter,
  breezyAdapter,
  oraclecloudAdapter,
  eightfoldAdapter,
  collageAdapter,
  careerpuckAdapter,
  polymerAdapter,
  doverAdapter,
  jibeapplyAdapter,
  notionAdapter,
  jobviteAdapter,
  ultiproAdapter,
  adpmyjobsAdapter,
  adpwfnAdapter,
  paycomAdapter,
  csodAdapter,
  taleoAdapter,
  trakstarAdapter,
  applicantproAdapter,
  clearcompanyAdapter,
  prevueapsAdapter,
  avatureAdapter,
  jazzhrAdapter,
  zohorecruitAdapter,
  successfactorsclassicAdapter,
  recruiteeAdapter,
  personioAdapter,
  joinAdapter,
  homerunAdapter,
  taleezAdapter,
  pinpointAdapter,
  factorialAdapter,
  hirehiveAdapter,
  softgardenAdapter,
  varbiAdapter,
  neogovAdapter,
  applitrackAdapter,
  pageupAdapter,
  darwinboxAdapter,
  hiringroomAdapter,
  mokahrAdapter
];
var byVendor = new Map(adapters.map((a) => [a.vendor, a]));
function parseAtsUrl(atsUrl) {
  if (!atsUrl) return null;
  for (const adapter of adapters) {
    const parts = adapter.parseUrl(atsUrl);
    if (parts) return { adapter, parts };
  }
  return null;
}
var KNOWN_VENDORS = new Set(adapters.map((a) => a.vendor));
function listAdapters() {
  return adapters;
}

// src/ats/name-probe.ts
var PROBE_TIMEOUT_MS = 4e3;
var MAX_CANDIDATES = 3;
var POSTING_SAMPLE = 5;
var MIN_MENTION_NAME_LENGTH = 4;
var SLUG_RE16 = /^[a-z0-9][a-z0-9-]{1,39}$/;
var LEGAL_SUFFIXES = /* @__PURE__ */ new Set([
  "inc",
  "incorporated",
  "llc",
  "ltd",
  "limited",
  "corp",
  "corporation",
  "co",
  "company",
  "plc",
  "gmbh",
  "ag",
  "sa",
  "hq",
  "group",
  "holdings"
]);
function nameWords(name) {
  const words = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) {
    words.pop();
  }
  return words;
}
function namesMatch(a, b) {
  const wa = nameWords(a);
  const wb = nameWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  return wa.join("") === wb.join("");
}
function domainLabel(websiteUrl) {
  if (!websiteUrl) return null;
  let host;
  try {
    host = new URL(websiteUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const labels = host.replace(/^www\./, "").split(".");
  if (labels.length < 2) return null;
  return labels[labels.length - 2];
}
function candidateSlugs(companyName, websiteUrl) {
  const words = nameWords(companyName);
  const out = [];
  const add = (s) => {
    if (s && SLUG_RE16.test(s) && !out.includes(s)) out.push(s);
  };
  add(words.join(""));
  add(domainLabel(websiteUrl));
  if (words.length > 1) add(words.join("-"));
  return out.slice(0, MAX_CANDIDATES);
}
function mentions(text, companyName) {
  const phrase = nameWords(companyName).join(" ");
  if (phrase.replace(/ /g, "").length < MIN_MENTION_NAME_LENGTH) return false;
  const haystack = ` ${nameWords(text).join(" ")} `;
  return haystack.includes(` ${phrase} `);
}
function postingsMentionCompany(texts, companyName) {
  const sample = texts.slice(0, POSTING_SAMPLE);
  if (sample.length === 0) return false;
  const hits = sample.filter((t) => mentions(t, companyName)).length;
  return hits * 2 > sample.length;
}
async function getJson(url) {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}
async function probeGreenhouse(slug, companyName) {
  const data = await getJson(
    `https://boards-api.greenhouse.io/v1/boards/${slug}`
  );
  return typeof data?.name === "string" && namesMatch(data.name, companyName);
}
async function probeAshby(slug, companyName) {
  const data = await getJson(
    `https://api.ashbyhq.com/posting-api/job-board/${slug}`
  );
  if (!Array.isArray(data?.jobs)) return false;
  const texts = data.jobs.map(
    (j) => typeof j?.descriptionPlain === "string" ? j.descriptionPlain : ""
  );
  return postingsMentionCompany(texts, companyName);
}
async function probeLever(slug, companyName) {
  const data = await getJson(
    `https://api.lever.co/v0/postings/${slug}?mode=json&limit=${POSTING_SAMPLE}`
  );
  if (!Array.isArray(data)) return false;
  const texts = data.map(
    (p) => [p?.descriptionPlain, p?.additionalPlain].filter((s) => typeof s === "string").join(" ")
  );
  return postingsMentionCompany(texts, companyName);
}
var PROBES = [
  { vendor: "greenhouse", probe: probeGreenhouse, boardUrl: (s) => `https://boards.greenhouse.io/${s}` },
  { vendor: "ashby", probe: probeAshby, boardUrl: (s) => `https://jobs.ashbyhq.com/${s}` },
  { vendor: "lever", probe: probeLever, boardUrl: (s) => `https://jobs.lever.co/${s}` }
];
async function probeAtsByName(companyName, websiteUrl) {
  const slugs = candidateSlugs(companyName, websiteUrl);
  if (slugs.length === 0) return null;
  const attempts = PROBES.flatMap(
    (p) => slugs.map((slug) => ({ p, slug, ok: p.probe(slug, companyName).catch(() => false) }))
  );
  for (const a of attempts) {
    if (await a.ok) {
      return { vendor: a.p.vendor, slug: a.slug, boardUrl: a.p.boardUrl(a.slug) };
    }
  }
  return null;
}

// src/read.ts
var JD_CHARS = 600;
var MAX_ROLES31 = 1e3;
var WORKDAY_GAP_MS = 4e3;
function clean2(s, n) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}
async function readBoard(b) {
  const base2 = { name: b.name, vendor: null, slug: null, boardUrl: null, status: "no_board", roles: [] };
  let parsed = parseAtsUrl(b.atsUrl ?? null);
  if (!parsed) {
    const hit = await probeAtsByName(b.name, b.website ?? null);
    if (hit) parsed = parseAtsUrl(hit.boardUrl);
  }
  if (!parsed) return { ...base2, status: b.atsUrl ? "unsupported" : "no_board" };
  const { adapter, parts } = parsed;
  const out = { ...base2, vendor: adapter.vendor, slug: parts.slug, boardUrl: adapter.boardUrl?.(parts.slug) ?? b.atsUrl ?? null };
  try {
    const roles = await adapter.fetchJobs(parts.slug);
    out.truncated = isTruncated(roles) || void 0;
    out.roles = roles.map((r) => ({
      title: clean2(r.title, 200),
      location: clean2(r.location, 160),
      team: clean2(r.departments?.join(", "), 120),
      url: /^https:\/\//.test(r.absoluteUrl) ? r.absoluteUrl : "",
      posted: r.postedAt ? new Date(r.postedAt).toISOString().slice(0, 10) : "",
      salary: clean2(r.compensation, 120),
      description: clean2(r.jdText, JD_CHARS)
    }));
    out.roles.sort((a, b2) => b2.posted.localeCompare(a.posted));
    if (out.roles.length > MAX_ROLES31) {
      out.roles = out.roles.slice(0, MAX_ROLES31);
      out.truncated = true;
    }
    out.status = out.roles.length ? "ok" : "empty";
  } catch (e) {
    out.status = "error";
    out.error = clean2(e instanceof Error ? e.message : e, 300);
  }
  return out;
}

// src/cli.ts
async function main() {
  const args = process.argv.slice(2);
  let boards;
  if (args[0] === "--url") {
    boards = [{ id: "url", name: args[2] ?? "", atsUrl: args[1] }];
  } else if (args[0] === "--vendors") {
    process.stdout.write(listAdapters().map((a) => a.displayName).sort().join("\n") + "\n");
    return;
  } else if (args[0]) {
    boards = JSON.parse(readFileSync(args[0], "utf8"));
  } else {
    boards = JSON.parse(readFileSync(0, "utf8"));
  }
  if (!Array.isArray(boards)) throw new Error("Expected a JSON array of boards");
  const results = {};
  let lastWorkday = 0;
  for (const b of boards) {
    if (!b || !b.id || !b.name) continue;
    if (/myworkdayjobs|workday/i.test(b.atsUrl ?? "")) {
      const wait = lastWorkday + WORKDAY_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastWorkday = Date.now();
    }
    results[b.id] = await readBoard(b);
    process.stderr.write(`${b.name}: ${results[b.id].status} ${results[b.id].roles.length}
`);
  }
  process.stdout.write(JSON.stringify({ format: "stillness-roles", version: 1, generatedAt: (/* @__PURE__ */ new Date()).toISOString(), boards: results }));
}
main().catch((e) => {
  process.stderr.write(String(e instanceof Error ? e.stack : e) + "\n");
  process.exit(1);
});
