// Reads one company's job board with Stillness's readers and returns the
// roles in the shape the Stillness app stores. Shared by the command
// (cli.ts) and the Supabase Edge Function (supabase/functions/stillness-readers).
import { parseAtsUrl } from "./ats/registry";
import { probeAtsByName } from "./ats/name-probe";
import { isTruncated } from "./ats/types";
export { listAdapters } from "./ats/registry";

export type Board = { id: string; name: string; atsUrl?: string | null; website?: string | null };

export type BoardResult = {
  name: string;
  vendor: string | null;
  slug: string | null;
  boardUrl: string | null;
  status: "ok" | "empty" | "no_board" | "unsupported" | "error";
  error?: string;
  truncated?: boolean;
  roles: {
    title: string;
    location: string;
    team: string;
    url: string;
    posted: string;
    salary: string;
    description: string;
  }[];
};

export const JD_CHARS = 600;
export const MAX_ROLES = 1000; // newest first; the app asks only for the titles it wants, so big boards are kept whole
export const WORKDAY_GAP_MS = 4000;

function clean(s: unknown, n: number): string {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

export async function readBoard(b: Board): Promise<BoardResult> {
  const base: BoardResult = { name: b.name, vendor: null, slug: null, boardUrl: null, status: "no_board", roles: [] };
  let parsed = parseAtsUrl(b.atsUrl ?? null);
  if (!parsed) {
    const hit = await probeAtsByName(b.name, b.website ?? null);
    if (hit) parsed = parseAtsUrl(hit.boardUrl);
  }
  if (!parsed) return { ...base, status: b.atsUrl ? "unsupported" : "no_board" };
  const { adapter, parts } = parsed;
  const out: BoardResult = { ...base, vendor: adapter.vendor, slug: parts.slug, boardUrl: adapter.boardUrl?.(parts.slug) ?? b.atsUrl ?? null };
  try {
    const roles = await adapter.fetchJobs(parts.slug);
    out.truncated = isTruncated(roles) || undefined;
    out.roles = roles.map((r) => ({
      title: clean(r.title, 200),
      location: clean(r.location, 160),
      team: clean(r.departments?.join(", "), 120),
      url: /^https:\/\//.test(r.absoluteUrl) ? r.absoluteUrl : "",
      posted: r.postedAt ? new Date(r.postedAt).toISOString().slice(0, 10) : "",
      salary: clean(r.compensation, 120),
      description: clean(r.jdText, JD_CHARS),
    }));
    out.roles.sort((a, b) => b.posted.localeCompare(a.posted));
    if (out.roles.length > MAX_ROLES) {
      out.roles = out.roles.slice(0, MAX_ROLES);
      out.truncated = true;
    }
    out.status = out.roles.length ? "ok" : "empty";
  } catch (e) {
    out.status = "error";
    out.error = clean(e instanceof Error ? e.message : e, 300);
  }
  return out;
}

