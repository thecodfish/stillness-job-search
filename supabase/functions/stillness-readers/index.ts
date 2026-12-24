// Stillness job board readers as a Supabase Edge Function.
//
// pg_cron calls this every five minutes (see the migration). Each call reads
// the few boards that are most overdue with Stillness's own readers
// (readers.mjs, built from readers/src) and saves their roles. A call with
// {"company": "<id>"} reads that company first.
//
// It connects straight to the database with SUPABASE_DB_URL, which every
// Edge Function has, so nothing is exposed through the Data API.

import postgres from "npm:postgres@3.4.5";
import { readBoard, WORKDAY_GAP_MS } from "./readers.mjs";

const BATCH = 8; // boards per call; keeps each call well inside the Free plan's limits
const STALE_MINUTES = 55; // a board read less than this long ago isn't due yet

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });

Deno.serve(async (req) => {
  let company: string | null = null;
  try {
    const body = await req.json();
    if (typeof body?.company === "string" && body.company) company = body.company;
  } catch {
    // no body: a scheduled run
  }

  const due = await sql<{ company_id: string; name: string; ats_url: string | null; website: string | null }[]>`
    select company_id, name, ats_url, website
      from stillness.boards
     where active
       and (company_id = ${company} or checked_at is null or checked_at < now() - make_interval(mins => ${STALE_MINUTES}))
     order by (company_id = ${company}) desc nulls last, checked_at asc nulls first
     limit ${BATCH}`;

  // Every run leaves a row, even with nothing to read, so setup and the app can
  // tell that the readers are running before there are any companies.
  const [run] = await sql<{ id: number }[]>`insert into stillness.runs (boards) values (${due.length}) returning id`;
  await sql`delete from stillness.runs where started_at < now() - interval '14 days'`;
  if (due.length === 0) return Response.json({ read: 0 });

  let ok = 0, failed = 0, lastWorkday = 0;

  for (const b of due) {
    if (/workday/i.test(b.ats_url ?? "")) {
      const wait = lastWorkday + WORKDAY_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastWorkday = Date.now();
    }
    const r = await readBoard({ id: b.company_id, name: b.name, atsUrl: b.ats_url, website: b.website });
    if (r.status === "ok" || r.status === "empty") ok++;
    if (r.status === "error") failed++;
    // A board found by name is saved, so later runs go straight to it.
    const atsUrl = b.ats_url ?? (r.boardUrl && r.status !== "no_board" ? r.boardUrl : null);
    await sql.begin(async (tx) => {
      await tx`
        update stillness.boards set
          checked_at = now(), status = ${r.status}, vendor = ${r.vendor}, board_url = ${r.boardUrl},
          error = ${r.error ?? null}, role_count = ${r.roles.length}, truncated = ${!!r.truncated},
          ats_url = ${atsUrl}
        where company_id = ${b.company_id}`;
      // Keep the last good roles when a board fails for a moment.
      if (r.status === "ok" || r.status === "empty") {
        await tx`
          insert into stillness.roles (company_id, roles, fetched_at)
          values (${b.company_id}, ${tx.json(r.roles)}, now())
          on conflict (company_id) do update set roles = excluded.roles, fetched_at = now()`;
      }
    });
  }

  await sql`update stillness.runs set ok = ${ok}, failed = ${failed} where id = ${run.id}`;
  return Response.json({ read: due.length, ok, failed });
});
