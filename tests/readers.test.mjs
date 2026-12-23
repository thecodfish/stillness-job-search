// Runs the bundled readers (readers/dist/readers.mjs) with the network
// replaced by recorded-shape vendor payloads, and checks the JSON the
// artifact reads. Live boards are checked separately (see tests/README.md).
//
//   node tests/readers.test.mjs
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "stillness-readers-"));

const stub = `
const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
const many = Array.from({ length: 1100 }, (_, i) => ({ id: 1000 + i, title: "Engineer " + i, absolute_url: "https://job-boards.greenhouse.io/bigco/jobs/" + (1000 + i), location: { name: "Remote" }, first_published: new Date(Date.UTC(2024, 0, 1) + i * 864e5).toISOString(), content: "&lt;p&gt;Role " + i + "&lt;/p&gt;" }));
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/acme/jobs")) return json({ jobs: [
    { id: 11, title: "Senior Product Manager", absolute_url: "https://job-boards.greenhouse.io/acme/jobs/11", location: { name: "Chicago, IL" }, departments: [{ name: "Product" }], first_published: "2026-12-01T10:00:00Z", content: "&lt;p&gt;Own the &amp;amp; roadmap.&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Ship weekly&lt;/li&gt;&lt;/ul&gt;" },
    { id: 12, title: "Staff Engineer", absolute_url: "https://job-boards.greenhouse.io/acme/jobs/12", location: { name: "Remote" }, departments: [], updated_at: "2026-11-02T10:00:00Z", content: "" } ] });
  if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/bigco/jobs")) return json({ jobs: many });
  if (u.startsWith("https://boards-api.greenhouse.io/v1/boards/gone/jobs")) return json({ status: 404 }, 404);
  if (u.startsWith("https://api.lever.co/v0/postings/plaid")) return json([
    { id: "a1", text: "Product Lead, Payments", hostedUrl: "https://jobs.lever.co/plaid/a1", createdAt: 1764547200000, categories: { location: "San Francisco", team: "Product" }, descriptionPlain: "Lead payments.", salaryRange: { min: 200000, max: 250000, currency: "USD", interval: "per-year-salary" } } ]);
  if (u.startsWith("https://api.ashbyhq.com/posting-api/job-board/linear")) return json({ jobs: [
    { id: "x1", title: "Product Manager", location: "Remote (US)", department: "Product", team: "Core", jobUrl: "https://jobs.ashbyhq.com/linear/x1", publishedAt: "2026-12-10T00:00:00Z", descriptionPlain: "Help build Linear.", isListed: true, compensation: { compensationTierSummary: "$180K – $220K" } },
    { id: "x2", title: "Hidden role", jobUrl: "https://jobs.ashbyhq.com/linear/x2", isListed: false } ] });
  // name probe for a company with no board link: Ashby has "probeco"
  if (u.includes("api.ashbyhq.com/posting-api/job-board/probeco")) return json({ jobs: [{ id: "p1", title: "PM", jobUrl: "https://jobs.ashbyhq.com/probeco/p1", isListed: true }], apiVersion: "1" });
  return json({ error: "not found" }, 404);
};
`;
writeFileSync(join(dir, "stub.mjs"), stub);
writeFileSync(join(dir, "boards.json"), JSON.stringify([
  { id: "c1", name: "Acme", atsUrl: "https://boards.greenhouse.io/acme" },
  { id: "c2", name: "Plaid", atsUrl: "https://jobs.lever.co/plaid" },
  { id: "c3", name: "Linear", atsUrl: "https://jobs.ashbyhq.com/linear" },
  { id: "c4", name: "Gone Inc", atsUrl: "https://boards.greenhouse.io/gone" },
  { id: "c5", name: "Homegrown Co", atsUrl: "https://homegrown.example/careers" },
  { id: "c6", name: "Bigco", atsUrl: "https://boards.greenhouse.io/bigco" },
  { id: "c7", name: "Nowhere Labs" },
]));

const run = spawnSync(process.execPath, ["--import", join(dir, "stub.mjs"), join(root, "readers/dist/readers.mjs"), join(dir, "boards.json")], { encoding: "utf8" });
assert.equal(run.status, 0, run.stderr);
const out = JSON.parse(run.stdout);
const b = out.boards;

assert.equal(out.format, "stillness-roles");
assert.equal(b.c1.vendor, "greenhouse");
assert.equal(b.c1.status, "ok");
assert.equal(b.c1.roles.length, 2);
assert.equal(b.c1.roles[0].title, "Senior Product Manager");
assert.equal(b.c1.roles[0].location, "Chicago, IL");
assert.equal(b.c1.roles[0].team, "Product");
assert.match(b.c1.roles[0].description, /Own the & roadmap/);
assert.equal(b.c2.vendor, "lever");
assert.equal(b.c2.roles[0].team, "Product");
assert.match(b.c2.roles[0].salary, /200/);
assert.equal(b.c3.vendor, "ashby");
assert.equal(b.c3.roles.length, 1, "unlisted Ashby roles are dropped");
assert.match(b.c3.roles[0].salary, /180K/);
assert.equal(b.c4.status, "error", "a dead board reports an error, not roles");
assert.equal(b.c5.status, "unsupported");
assert.equal(b.c6.roles.length, 1000, "very big boards are capped at 1,000 roles");
assert.equal(b.c6.truncated, true);
assert.ok(b.c6.roles[0].posted > b.c6.roles[999].posted, "newest roles are kept");
assert.ok(["no_board", "ok"].includes(b.c7.status));
for (const r of Object.values(b).flatMap((x) => x.roles)) assert.ok(r.url === "" || r.url.startsWith("https://"));

const vendors = spawnSync(process.execPath, [join(root, "readers/dist/readers.mjs"), "--vendors"], { encoding: "utf8" });
assert.ok(vendors.stdout.trim().split("\n").length >= 45, "all readers are bundled");

console.log(`readers: ok (${Object.keys(b).length} boards, ${vendors.stdout.trim().split("\n").length} vendors bundled)`);
