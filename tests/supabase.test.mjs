// Runs the Supabase side for real on a plain local Postgres:
// the migration (with tests/supabase/shim.sql standing in for pg_cron,
// pg_net and Vault), the SQL functions the app calls through the Supabase
// connector, and the stillness-readers Edge Function itself (its Deno entry
// bundled for Node, with the network replaced by vendor-shaped responses).
//
//   DATABASE_URL=postgres://postgres@localhost:5432/postgres node tests/supabase.test.mjs
//   (needs: npm i postgres esbuild)
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import postgres from "postgres";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL to a throwaway Postgres database");
const sql = postgres(url, { onnotice: () => {} });

// fresh database state
await sql.unsafe(`drop schema if exists stillness cascade; drop schema if exists net cascade; drop schema if exists cron cascade; drop schema if exists vault cascade;`);
await sql.unsafe(readFileSync(join(root, "tests/supabase/shim.sql"), "utf8"));
const migration = readFileSync(join(root, "supabase/migrations/20261223000000_stillness_readers.sql"), "utf8")
  .replace(/^create extension.*$/gm, "-- (extension provided by the shim)");
await sql.unsafe(migration);
await sql.unsafe(migration); // runs twice cleanly
await sql`insert into vault.decrypted_secrets values ('stillness_project_url', 'https://ref.supabase.co'), ('stillness_function_key', 'pk_test')`;

const one = async (q) => Object.values((await sql.unsafe(q))[0])[0];

// the schedule exists once
const jobs = await sql`select jobname, schedule from cron.job`;
assert.equal(jobs.length, 1);
assert.equal(jobs[0].schedule, "*/5 * * * *");

// the app syncs its list, with the same dollar-quoting it uses (after the
// Edge Function is loaded below and has run once with no companies)
const tag = "sjsabc123";
const list = [
  { id: "c1", name: "Acme", atsUrl: "https://boards.greenhouse.io/acme", website: "https://acme.example", active: true },
  { id: "c2", name: "Plaid", atsUrl: "https://jobs.lever.co/plaid", website: "", active: true },
  { id: "c3", name: "O'Brien & Co", atsUrl: "", website: "", active: true },
  { id: "c4", name: "Archived Inc", atsUrl: "https://boards.greenhouse.io/arch", website: "", active: false },
  { id: "c5", name: "Gone Inc", atsUrl: "https://boards.greenhouse.io/gone", website: "", active: true },
];

// the Edge Function, bundled for Node with a Deno stand-in
const dir = mkdtempSync(join(tmpdir(), "stillness-edge-"));
await build({
  entryPoints: [join(root, "supabase/functions/stillness-readers/index.ts")],
  bundle: true, platform: "node", format: "esm", outfile: join(dir, "fn.mjs"), logLevel: "error",
  plugins: [{ name: "npm", setup(b) { b.onResolve({ filter: /^npm:postgres/ }, () => ({ path: import.meta.resolve("postgres"), external: true })); } }],
});
let handler;
globalThis.Deno = { env: { get: (k) => (k === "SUPABASE_DB_URL" ? url : undefined) }, serve: (h) => { handler = h; } };
const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/acme/jobs")) return json({ jobs: [{ id: 1, title: "Product Manager", absolute_url: "https://job-boards.greenhouse.io/acme/jobs/1", location: { name: "Remote" }, first_published: "2026-12-01T00:00:00Z", content: "Build things" }] });
  if (u.startsWith("https://api.lever.co/v0/postings/plaid")) return json([{ id: "a", text: "Product Lead", hostedUrl: "https://jobs.lever.co/plaid/a", createdAt: 1764547200000, categories: { location: "SF" } }]);
  if (u.includes("api.ashbyhq.com/posting-api/job-board/obrienco")) return json({ jobs: [{ id: "x", title: "PM", jobUrl: "https://jobs.ashbyhq.com/obrienco/x", isListed: true }] });
  return json({}, 404);
};
await import(pathToFileURL(join(dir, "fn.mjs")).href);
const call = async (body) => (await handler(new Request("https://x/functions/v1/stillness-readers", { method: "POST", body: body ? JSON.stringify(body) : undefined }))).json();

// with no companies yet, a run still leaves a row, so setup can be checked
assert.equal((await call()).read, 0);
assert.equal((await sql`select boards from stillness.runs`).length, 1);
assert.ok((await one(`select stillness.status() as s`)).lastRunAt, "an empty run counts as a run");

assert.equal(await one(`select stillness.sync_boards($${tag}$${JSON.stringify(list)}$${tag}$::jsonb) as n`), 5);
const r1 = await call();
assert.equal(r1.read, 4, "archived companies aren't read");
const boards = Object.fromEntries((await sql`select * from stillness.boards`).map((b) => [b.company_id, b]));
assert.equal(boards.c1.status, "ok");
assert.equal(boards.c1.vendor, "greenhouse");
assert.equal(boards.c1.role_count, 1);
assert.equal(boards.c2.vendor, "lever");
assert.equal(boards.c5.status, "error");
assert.equal(boards.c4.checked_at, null);
assert.ok(["no_board", "ok"].includes(boards.c3.status));
if (boards.c3.status === "ok") assert.match(boards.c3.ats_url, /ashbyhq/, "a board found by name is remembered");

// nothing is due right after a run; a company asked for by name is read anyway
assert.equal((await call()).read, 0);
assert.equal((await call({ company: "c1" })).read, 1);

// what the app reads back
const summary = await one(`select stillness.roles_summary() as s`);
assert.equal(summary.length, 4);
const acme = summary.find((x) => x.id === "c1");
assert.equal(acme.roleCount, 1);
const roles = await one(`select stillness.roles_for('c1') as r`);
assert.equal(roles[0].title, "Product Manager");
assert.equal(roles[0].url, "https://job-boards.greenhouse.io/acme/jobs/1");
assert.equal(JSON.stringify(await one(`select stillness.roles_for('nope') as r`)), "[]");
// title keywords: every word of one keyword must be in the title
assert.equal((await one(`select stillness.roles_for('c1', 'product manager, pm') as r`)).length, 1);
assert.equal((await one(`select stillness.roles_for('c1', 'manager product') as r`)).length, 1);
assert.equal((await one(`select stillness.roles_for('c1', 'engineer; designer') as r`)).length, 0);
assert.equal((await one(`select stillness.roles_for('c1', ' , ') as r`)).length, 1);
assert.equal((await one(`select stillness.roles_for('c1', 'pro') as r`)).length, 0, "whole words only");
assert.equal((await one(`select stillness.roles_for('c1', 'product') as r`)).length, 1);
const status = await one(`select stillness.status() as s`);
assert.equal(status.scheduled, true);
assert.equal(status.withRoles >= 2, true);

// a failed read keeps the last good roles
globalThis.fetch = async () => json({}, 500);
await sql`update stillness.boards set checked_at = null where company_id = 'c1'`;
await call();
assert.equal((await one(`select stillness.roles_for('c1') as r`)).length, 1);
assert.equal((await sql`select status from stillness.boards where company_id = 'c1'`)[0].status, "error");

// run_now: queues the Edge Function through pg_net with the Vault key
await one(`select stillness.run_now('c2') as r`);
const callRow = (await sql`select * from net.calls order by id desc limit 1`)[0];
assert.equal(callRow.url, "https://ref.supabase.co/functions/v1/stillness-readers");
assert.equal(callRow.headers.Authorization, "Bearer pk_test");
assert.equal(callRow.body.company, "c2");
assert.equal((await sql`select checked_at from stillness.boards where company_id = 'c2'`)[0].checked_at, null);

// a changed job board link is read again soon; a company dropped from the list stops
await one(`select stillness.sync_boards($${tag}$${JSON.stringify([{ ...list[0], atsUrl: "https://jobs.lever.co/acme" }])}$${tag}$::jsonb) as n`);
const after = Object.fromEntries((await sql`select company_id, active, checked_at from stillness.boards`).map((b) => [b.company_id, b]));
assert.equal(after.c1.checked_at, null);
assert.equal(after.c2.active, false);

// the app's dollar-quoting survives quotes and dollar signs in names
await one(`select stillness.sync_boards($${tag}$${JSON.stringify([{ id: "q", name: "It's $5 $$ Co", atsUrl: "", website: "", active: true }])}$${tag}$::jsonb) as n`);
assert.equal((await sql`select name from stillness.boards where company_id = 'q'`)[0].name, "It's $5 $$ Co");

// nothing in the schema is reachable by the API roles
const grants = await sql`select has_schema_privilege('anon', 'stillness', 'usage') as a, has_schema_privilege('authenticated', 'stillness', 'usage') as b`;
assert.equal(grants[0].a, false);
assert.equal(grants[0].b, false);

await sql.end();
console.log("supabase: migration, SQL functions and Edge Function ok");
process.exit(0);
