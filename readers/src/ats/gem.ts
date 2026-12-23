// Gem ATS. Public per-board GraphQL endpoint, no auth:
//   POST https://jobs.gem.com/api/public/graphql/batch
//   header: { "batch": "true" }
//   body:   [{ operationName, variables, query }]  // batch — array
//
// Gem hosts all customer boards under a single host (jobs.gem.com) with
// the customer slug as the first path segment — same shape as
// Greenhouse / Lever / SmartRecruiters. Posting URLs look like
//   https://jobs.gem.com/<slug>/<id>
// where <id> is the GraphQL Relay node id of the posting (base64 of
// "jobpost:<internal>"); we use it verbatim as externalRoleId so URL
// construction round-trips.
//
// Response shape (per JobBoardList): the batch endpoint returns an
// array of results; result[0].data.oatsExternalJobPostings.jobPostings
// is the list. Each posting carries id, extId, title, locations[],
// and job.{department,locationType,employmentType}. JD text and
// posting timestamps are NOT in the list — they live on a per-posting
// detail query — so we deliberately skip detail fetches here, matching
// the SmartRecruiters convention (smartrecruiters.ts:14-16): big boards
// would dominate latency on N+1 fetches. AZI-31 (fit grouping) is the
// consumer of jdText and can choose its own per-role detail strategy.
//
// Query string pulled verbatim from a browser network capture and
// stripped of __typename selections (unused) and the JobBoardTheme /
// filter ops Gem's frontend bundles in the same batch (irrelevant for
// our cache).

import {
  type AtsAdapter,
  type AtsRole,
  type AtsUrlParts,
  AtsFetchError,
  readVendorJson,
} from "./types";

const GEM_HOST = "jobs.gem.com";
const GEM_GRAPHQL = "https://jobs.gem.com/api/public/graphql/batch";

const JOB_BOARD_LIST_QUERY = `query JobBoardList($boardId: String!) {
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

function parseUrl(raw: string): AtsUrlParts | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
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
  // Posting URLs are /<slug>/<relay-node-id>. The id is opaque base64
  // (jobpost:<internal>) — keep it verbatim so it matches what the
  // GraphQL response's `id` field will yield for the same posting.
  const jobId = segments.length >= 2 ? segments[1] : null;
  return { slug, jobId: jobId || null };
}

type RawGemLocation = {
  city?: string;
  isoCountry?: string;
  isRemote?: boolean;
  name?: string;
};

type RawGemPosting = {
  id?: string;
  extId?: string;
  title?: string;
  locations?: RawGemLocation[];
  job?: {
    department?: { name?: string } | null;
    locationType?: string;
    employmentType?: string;
  } | null;
};

type RawGemBatchResult = {
  data?: {
    oatsExternalJobPostings?: { jobPostings?: RawGemPosting[] } | null;
  };
  errors?: Array<{ message?: string }>;
};

async function fetchJobs(slug: string): Promise<AtsRole[]> {
  const body = JSON.stringify([
    {
      operationName: "JobBoardList",
      variables: { boardId: slug },
      query: JOB_BOARD_LIST_QUERY,
    },
  ]);

  let res: Response;
  try {
    res = await fetch(GEM_GRAPHQL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        // Gem's frontend signals batch with this header. Required:
        // without it, the endpoint returns a different (non-array)
        // shape that breaks parsing.
        batch: "true",
      },
      body,
    });
  } catch (e) {
    throw new AtsFetchError(
      `network error fetching gem slug ${slug}: ${e instanceof Error ? e.message : String(e)}`,
      "gem",
    );
  }
  if (!res.ok) {
    throw new AtsFetchError(
      `gem responded ${res.status} for slug ${slug}`,
      "gem",
      res.status,
    );
  }

  const batch = await readVendorJson<RawGemBatchResult[]>(res, "gem");
  // Batch endpoint returns one result per operation in send order. We
  // sent a single JobBoardList op, so it's at [0]. Be defensive — a
  // misconfigured proxy could return an unexpected shape.
  const first = Array.isArray(batch) ? batch[0] : undefined;
  if (!first) {
    throw new AtsFetchError(
      `gem returned empty batch for ${slug}`,
      "gem",
    );
  }

  // GraphQL errors arrive in errors[] with HTTP 200. Unknown boards
  // hit this path — surface as 404 so the route's slug-not-found
  // handling (demote vendor, stop showing the Roles button) engages.
  if (first.errors?.length) {
    const msg = first.errors
      .map((e) => e.message ?? "")
      .filter(Boolean)
      .join("; ");
    const looksLikeNotFound = /not.?found|no .*board|does not exist/i.test(msg);
    throw new AtsFetchError(
      `gem graphql error for ${slug}: ${msg}`,
      "gem",
      looksLikeNotFound ? 404 : undefined,
    );
  }

  const postings =
    first.data?.oatsExternalJobPostings?.jobPostings ?? [];
  return postings
    .map((p) => normalizePosting(p, slug))
    .filter((p): p is AtsRole => p !== null);
}

function normalizePosting(
  raw: RawGemPosting,
  slug: string,
): AtsRole | null {
  // Use `id` (Relay node id) as the cache key — it's what appears in
  // the URL, so absoluteUrl is deterministic from the cached row alone.
  // `extId` is the customer's own requisition number when set; not
  // required and not always populated.
  const externalRoleId = raw.id?.trim();
  if (!externalRoleId || !raw.title) return null;

  const department = raw.job?.department?.name?.trim();
  const departments = department ? [department] : [];

  return {
    externalRoleId,
    title: raw.title.trim(),
    location: formatLocation(raw.locations, raw.job?.locationType),
    departments,
    absoluteUrl: `https://${GEM_HOST}/${slug}/${externalRoleId}`,
    // List endpoint omits both. Deferred to AZI-31's per-role detail
    // strategy when fit-grouping needs JD text. postedAt left null
    // rather than guessed; the cache's first_seen_at acts as a
    // reasonable lower-bound proxy for "when did we first see this".
    jdText: "",
    postedAt: null,
  };
}

function formatLocation(
  locs: RawGemLocation[] | undefined,
  locationType: string | undefined,
): string | null {
  const wheres = (locs ?? [])
    .map((l) => {
      // Prefer "city, country"; fall back to whatever `name` Gem set
      // (some accounts only fill the human-readable label).
      const parts = [l.city, l.isoCountry].filter(
        (s): s is string => typeof s === "string" && s.length > 0,
      );
      if (parts.length > 0) return parts.join(", ");
      return l.name?.trim() ?? "";
    })
    .filter((s) => s.length > 0);
  // Dedupe — Gem occasionally lists the same city twice when a job
  // is tagged with multiple internal location records that resolve
  // to one human-readable place.
  const unique = Array.from(new Set(wheres));
  const where = unique.join(" · ");
  // Remote signal lives on the job (locationType) AND on each
  // location (isRemote). The job-level field is the canonical
  // "this is a remote role" classification; the per-location flag
  // is for hybrid roles where some sites are remote-only.
  const isRemote =
    locationType?.toLowerCase() === "remote" ||
    (locs?.some((l) => l.isRemote) ?? false);
  if (isRemote) {
    return where ? `Remote · ${where}` : "Remote";
  }
  return where || null;
}

function boardUrl(slug: string): string {
  return `https://${GEM_HOST}/${slug}`;
}

export const gemAdapter: AtsAdapter = {
  // AZI-297: boards the nightly reader check fetches.
  checkBoards: ["retool", "linktree"],
  vendor: "gem",
  displayName: "Gem",
  parseUrl,
  fetchJobs,
  boardUrl,
  // No verifySlugExists — Gem's GraphQL surfaces unknown slugs via
  // errors[] in fetchJobs, which we map to 404. The other adapters
  // need verifySlugExists because some return 200 [] indistinguishable
  // from a real empty board; that doesn't apply here.
};
