// Drives app/index.html in jsdom with a stand-in for Claude's artifact
// runtime (db, sample, mcp) and walks the whole job-search loop:
// brain dump -> lists -> rubric -> add company -> links -> research ->
// fit score -> roles from the readers -> role scores -> suggestions ->
// backup and restore, plus the outside-Claude fallback.
//
//   node tests/app.test.mjs       (needs jsdom: npm i jsdom)
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "app/index.html"), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 3000) {
  const t = Date.now();
  while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(10); }
  throw new Error("timed out waiting for " + label);
}

// ---------- fake artifact runtime ----------
function fakeDb(store) {
  const snap = (id, v) => ({ id, exists: v !== undefined, data: () => (v === undefined ? undefined : Object.freeze(structuredClone(v))), metadata: { fromCache: false, hasPendingWrites: false } });
  const doc = (p) => ({
    id: p.split("/").pop(), path: p,
    async get() { return snap(p.split("/").pop(), store.get(p)); },
    async set(d) { store.set(p, structuredClone(d)); },
    async update(d) { store.set(p, { ...store.get(p), ...d }); },
    async delete() { store.delete(p); },
  });
  const collection = (c) => ({
    path: c, doc: (id) => doc(c + "/" + id),
    async get() {
      const docs = [...store.entries()].filter(([k]) => k.startsWith(c + "/") && !k.slice(c.length + 1).includes("/")).map(([k, v]) => snap(k.slice(c.length + 1), v));
      return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false } };
    },
  });
  return { doc, collection };
}

const RUBRIC_I = { dimensions: [
  { name: "Remote-first", tier: 1, scope: "job", rungs: { STRONG_PASS: "remote-first", PASS: "remote ok", SOFT_FAIL: "hybrid", HARD_FAIL: "office only" }, evidence: "remote policy", sourceWantRanks: [1] },
  { name: "Total comp", tier: 1, scope: "job", rungs: { STRONG_PASS: ">250k", PASS: ">220k", SOFT_FAIL: ">200k", HARD_FAIL: "<200k" }, evidence: "postings", sourceWantRanks: [2] },
  { name: "Product craft", tier: 2, scope: "company", rungs: { STRONG_PASS: "a", PASS: "b", SOFT_FAIL: "c", HARD_FAIL: "d" }, evidence: "design team", sourceWantRanks: [3] },
] };
const RUBRIC_T = { dimensions: [
  { name: "Ambiguity to a plan", tier: 2, scope: "company", rungs: { STRONG_PASS: "growth stage", PASS: "b", SOFT_FAIL: "c", HARD_FAIL: "d" }, evidence: "stage" },
  { name: "Marketplaces", tier: 3, scope: "company", rungs: { STRONG_PASS: "marketplace", PASS: "b", SOFT_FAIL: "c", HARD_FAIL: "d" }, evidence: "model" },
] };

function fakeSample(calls) {
  const json = async (prompt, opts = {}) => {
    calls.push({ prompt, opts });
    await sleep(5);
    if (prompt.includes("free-form brain dump")) return { wants: ["Remote-first team", "Total comp over 220k", "Real product craft"], donts: ["No crypto"], powers: [{ title: "Ambiguity to a plan", text: "I turn fuzzy problems into plans." }], domain: { title: "Marketplaces", text: "Ten years of two-sided marketplaces." } };
    if (prompt.includes("`## Research Hints`")) return { hints: ["Check remote policy on the careers page", "Pull comp from postings"] };
    if (prompt.includes('"What I want that they have"')) return RUBRIC_I;
    if (prompt.includes('"What they want that I have"')) return RUBRIC_T;
    if (prompt.includes("Find the official links")) return { official_website: "https://acme.example", linkedin_company_url: "https://www.linkedin.com/company/acme", careers_page_url: "https://acme.example/careers", ats_jobs_url: "https://boards.greenhouse.io/acme", ats_vendor: "Greenhouse", note: "" };
    if (prompt.includes("research dossier")) return { company_overview: "Acme makes rockets <script>alert(1)</script>.", remote_policy: "Remote-first since 2020.", funding_and_financials: "Series C.", sources: [{ title: "Acme", url: "https://acme.example" }, { title: "bad", url: "javascript:alert(1)" }], links: {} };
    if (prompt.includes("You are scoring how well a company fits")) return { scores: { d1: { score: "STRONG_PASS", confidence: "high", reasoning: "Remote-first since 2020.", evidence_source: "company_level" }, d2: { score: "SOFT_FAIL", confidence: "low", reasoning: "No comp found.", evidence_source: "none" }, d3: { score: "PASS", confidence: "high", reasoning: "Strong design team." }, d4: { score: "Strong pass", confidence: "high", reasoning: "Growth stage." }, d5: { score: "HARD_FAIL", confidence: "high", reasoning: "Not a marketplace." } }, keyFlags: ["+Remote", "-No marketplace"], summary: "You'd like the remote setup.", questions: [{ slug: "d2", cause: "evidence_thin", question: "What's the comp band?", why: "No posting lists it." }] };
    if (prompt.includes("OPEN ROLES")) return { roles: [{ i: 0, scores: { j1: "STRONG_PASS", j2: "PASS" }, note: "Remote and paid well." }] };
    if (prompt.includes("Find the current open job postings")) return { roles: [{ title: "PM", location: "Remote", url: "https://acme.example/jobs/1" }] };
    if (prompt.includes("Suggest companies")) return { suggestions: [{ name: "Etsy", website: "https://etsy.com", why: "A marketplace you'd know." }, { name: "Acme", website: "https://acme.example", why: "dupe" }] };
    if (prompt.includes("They asked for a change")) { const cur = JSON.parse(prompt.slice(prompt.indexOf("{\"hints\""), prompt.lastIndexOf("}") + 1).split("\n\nReturn ONLY JSON")[0]); cur.dimensions[0].tier = 2; return { ...cur, changeNote: "You made remote less strict." }; }
    throw { code: "invalid_json", message: "unexpected prompt" };
  };
  const fn = async (p, o) => ({ text: JSON.stringify(await json(p, o)), truncated: false });
  fn.json = json; fn.limits = async () => ({ maxPromptBytes: 262144, webSearch: true });
  return fn;
}

// A stand-in for the seeker's Supabase project behind the Supabase connector:
// answers the stillness.* SQL functions the page calls, in the connector's
// own reply format (rows as JSON inside an untrusted-data block).
function fakeSupabase(sb) {
  const reply = (rows) => ({ content: [{ type: "text", text: `Below is the result of the SQL query.\n\n<untrusted-data-abc123>\n${JSON.stringify(rows)}\n</untrusted-data-abc123>\n\nUse this data to inform your next steps.` }] });
  return async (input) => {
    const q = input.query;
    assert.equal(input.project_id, "abcdefghijklmnopqrst");
    let m;
    if ((m = q.match(/stillness\.sync_boards\(\$(sjs\w+)\$([\s\S]*)\$\1\$::jsonb\)/))) { sb.boards = JSON.parse(m[2]); return reply([{ n: sb.boards.length }]); }
    if (q.includes("stillness.roles_summary()")) return reply([{ s: sb.boards.filter((b) => b.active).map((b) => ({ id: b.id, status: sb.roles[b.id] ? "ok" : "no_board", vendor: sb.roles[b.id] ? "greenhouse" : null, roleCount: (sb.roles[b.id] || []).length, checkedAt: new Date().toISOString() })) }]);
    if ((m = q.match(/stillness\.roles_for\('([^']*)'/))) return reply([{ r: sb.roles[m[1]] || [] }]);
    if (q.includes("stillness.status()")) return reply([{ s: { lastRunAt: new Date().toISOString(), boards: sb.boards.length, withRoles: 1, failing: 0, scheduled: true } }]);
    if ((m = q.match(/stillness\.run_now\(('([^']*)'|null)\)/))) { sb.runs.push(m[2] || null); return reply([{ r: 1 }]); }
    throw { code: "tool_error", message: "unexpected query: " + q };
  };
}

function boot({ withClaude = true, store = new Map(), calls = [], mcpCalls = [], sb = { boards: [], roles: {}, runs: [] } } = {}) {
  const dom = new JSDOM(html, {
    runScripts: "dangerously", url: "https://example.claudeusercontent.com/",
    beforeParse(w) {
      if (withClaude) {
        const db = fakeDb(store), sample = fakeSample(calls);
        const sql = fakeSupabase(sb);
        const mcp = { callTool: async (s, t, i) => { mcpCalls.push({ s, t, i }); if (s === "Supabase" && t === "execute_sql") return sql(i); throw { code: "not_in_manifest" }; }, listTools: async () => ({ servers: [] }) };
        w.claude = { use: async (n) => (n === "db" ? db : n === "sample" ? sample : n === "mcp" ? mcp : null) };
      }
    },
  });
  return { dom, w: dom.window, d: dom.window.document, store, calls, mcpCalls, sb };
}
const click = (d, id) => d.getElementById(id).dispatchEvent(new d.defaultView.MouseEvent("click", { bubbles: true }));

// ---------- 1. full loop inside Claude ----------
{
  const t = boot();
  const { w, d, store, calls } = t;
  await until(() => w.__stillness?.ready, "boot");
  const S = w.__stillness.S;

  // brain dump -> lists
  w.location.hash = "#profile"; await sleep(20);
  d.getElementById("braindump").value = "I want a remote-first team that pays well and cares about craft. I turn ambiguity into plans. No crypto.";
  click(d, "draftBtn");
  await until(() => S.profile.wants.length === 3, "draft lists");
  assert.equal(S.profile.powers[0].title, "Ambiguity to a plan");
  assert.equal(S.profile.domain.title, "Marketplaces");
  assert.ok(store.get("config/profile"), "profile saved to the artifact database");
  d.getElementById("roleKw").value = "product manager, product lead"; click(d, "saveProfile"); await sleep(20);

  // rubric: three parallel calls like Stillness
  w.location.hash = "#rubric"; await sleep(20);
  click(d, "genRubric");
  await until(() => S.rubric, "rubric");
  assert.equal(S.rubric.dimensions.length, 5);
  assert.equal(S.rubric.dimensions.filter((x) => x.side === "what_they_want").length, 2);
  assert.deepEqual(S.rubric.hints.length, 2);
  assert.equal(S.rubric.version, 1);
  const wiw = calls.find((c) => c.prompt.includes('"What I want that they have"')).prompt;
  assert.match(wiw, /Ranked 1–1 → Tier 1/, "tiering rule follows rank position");
  assert.match(d.getElementById("rubricBody").textContent, /Soft pass/);

  // revise -> version 2, old version kept
  d.getElementById("reviseText").value = "Remote matters less";
  click(d, "reviseBtn");
  await until(() => S.rubric.version === 2, "revise");
  assert.equal(S.versions.length, 1);
  assert.ok(store.get("rubric_versions/v1"));
  assert.equal(S.rubric.dimensions[0].tier, 2);
  assert.equal(S.rubric.dimensions[0].id, S.versions[0].dimensions[0].id, "unchanged dimensions keep their ids");

  // add company -> links via web search
  w.location.hash = "#board"; await sleep(20);
  d.getElementById("addName").value = "Acme";
  d.getElementById("addForm").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  const acme = await until(() => [...S.companies.values()].find((c) => c.name === "Acme" && c.linksStatus === "done"), "links");
  assert.equal(acme.ats, "https://boards.greenhouse.io/acme");
  assert.ok(calls.find((c) => c.prompt.includes("Find the official links")).opts.webSearch, "link lookup uses web search");

  // research + score
  d.querySelector(`[data-open="${acme.id}"]`).click();
  await until(() => d.getElementById("evalBtn"), "drawer");
  click(d, "evalBtn");
  const ev = await until(() => S.evals.get(acme.id), "eval", 4000);
  const dos = S.dossiers.get(acme.id);
  assert.equal(dos.sources.length, 1, "non-https sources are dropped");
  assert.ok(calls.find((c) => c.prompt.includes("research dossier")).opts.webSearch);
  assert.ok(!calls.find((c) => c.prompt.includes("You are scoring how well")).opts.webSearch, "scoring reads the dossier, no live search");
  assert.equal(ev.dimensions.find((x) => x.name === "Ambiguity to a plan").score, "STRONG_PASS", "'Strong pass' is normalized");
  assert.equal(ev.dimensions.find((x) => x.name === "Total comp").confidence, "low");
  const { sideScore, verdict } = w.__stillness;
  assert.equal(JSON.stringify(ev.whatIWant), JSON.stringify(sideScore(ev.dimensions, "what_i_want")));
  assert.equal(ev.verdict, verdict(ev.whatIWant, ev.whatTheyWant));
  assert.equal(ev.rubricVersion, 2);
  await sleep(30);
  const panel = d.getElementById("panel");
  assert.match(panel.textContent, /Pass/);
  assert.match(panel.textContent, /What's the comp band\?/);
  assert.ok(!panel.querySelector("script"), "research text is never rendered as markup");
  assert.match(panel.innerHTML, /&lt;script&gt;/);

  // connect the readers: paste the Supabase project id on Your data
  w.location.hash = "#data"; await sleep(20);
  await until(() => d.getElementById("sbProject"), "supabase field");
  d.getElementById("sbProject").value = "abcdefghijklmnopqrst";
  click(d, "sbSave");
  await until(() => w.__stillness.SB.ok, "supabase connected");
  assert.equal(t.sb.boards.length, 1, "the company list is sent to Supabase");
  assert.equal(t.sb.boards[0].atsUrl, "https://boards.greenhouse.io/acme");
  assert.ok(store.get("config/supabase"));
  // the Edge Function reads Acme's board (simulated here) ...
  t.sb.roles[acme.id] = [
    { title: "Senior Product Manager", location: "Remote", url: "https://job-boards.greenhouse.io/acme/jobs/11", salary: "", team: "Product", description: "Own the roadmap" },
    { title: "Staff Engineer", location: "Remote", url: "https://job-boards.greenhouse.io/acme/jobs/12", salary: "", team: "", description: "" } ];
  // ... and a fresh load of the page picks the roles up
  const t2 = boot({ store, calls: [], sb: t.sb });
  await until(() => t2.w.__stillness?.ready && t2.w.__stillness.SB.ok, "reboot");
  const S2 = t2.w.__stillness.S;
  assert.equal(S2.companies.size, 1);
  await until(() => t2.d.querySelector(".card .meta")?.textContent.includes("2 open roles"), "role count on card");
  t2.d.querySelector(`[data-open="${acme.id}"]`).click();
  await until(() => t2.d.getElementById("scoreRolesBtn"), "roles in drawer");
  assert.match(t2.d.getElementById("panel").textContent, /Senior Product Manager/);
  assert.doesNotMatch(t2.d.getElementById("panel").textContent, /Staff Engineer/, "roles outside the seeker's titles are hidden");
  click(t2.d, "scoreRolesBtn");
  await until(() => S2.roles.get(acme.id)?.roles?.[0]?.fitLabel, "role scores");
  const rolePrompt = t2.calls.find((c) => c.prompt.includes("OPEN ROLES")).prompt;
  assert.doesNotMatch(rolePrompt, /Staff Engineer/, "only matching roles are scored");
  assert.equal(S2.roles.get(acme.id).roles[0].fitLabel, "STRONG_PASS");
  await sleep(20);
  assert.match(t2.d.getElementById("panel").textContent, /Pass/, "fit stays attached to the live roles");
  // read one company's board now
  click(t2.d, "runReadersD");
  await until(() => t.sb.runs.length, "run_now");
  assert.equal(t.sb.runs[0], acme.id);
  // a stage change syncs the list again (archived companies stop being read)
  t2.d.getElementById("stageSel").value = "archive";
  t2.d.getElementById("stageSel").dispatchEvent(new t2.w.Event("change"));
  await until(() => t.sb.boards[0]?.active === false, "archived company stops being read", 5000);
  t2.d.getElementById("stageSel").value = "backlog";
  t2.d.getElementById("stageSel").dispatchEvent(new t2.w.Event("change"));
  await until(() => t.sb.boards[0]?.active === true, "back on the list", 5000);

  // suggestions skip companies already on the board
  t2.w.location.hash = "#suggest"; await sleep(20);
  click(t2.d, "suggestBtn");
  await until(() => S2.suggestions.items.length, "suggestions");
  assert.equal(JSON.stringify(S2.suggestions.items.map((x) => x.name)), JSON.stringify(["Etsy"]));
  t2.d.querySelector("[data-acc]").click();
  await until(() => [...S2.companies.values()].some((c) => c.name === "Etsy"), "accept suggestion");

  // backup + restore into an empty artifact
  t2.w.location.hash = "#data"; await sleep(20);
  click(t2.d, "exportBtn"); await sleep(30);
  const backup = t2.d.getElementById("importText").value;
  assert.ok(backup.includes("stillness-job-search"));
  const t3 = boot({ store: new Map() });
  await until(() => t3.w.__stillness?.ready, "boot 3");
  t3.w.location.hash = "#data"; await sleep(20);
  t3.d.getElementById("importText").value = backup;
  click(t3.d, "importBtn"); click(t3.d, "importBtn");
  await until(() => t3.w.__stillness.S.companies.size === 2, "restore");
  assert.ok(t3.store.get("config/rubric"));
  console.log("app: full loop ok");
}

// ---------- 2. outside Claude: works locally, AI off ----------
{
  const t = boot({ withClaude: false });
  await until(() => t.w.__stillness?.ready, "boot local");
  assert.match(t.d.getElementById("bannerText").textContent, /this browser only/);
  t.d.getElementById("addName").value = "Solo";
  t.d.getElementById("addForm").dispatchEvent(new t.w.Event("submit", { bubbles: true, cancelable: true }));
  await until(() => t.w.__stillness.S.companies.size === 1, "local add");
  await sleep(30);
  assert.match(t.d.getElementById("statusText").textContent, /inside Claude/);
  console.log("app: outside-Claude fallback ok");
}
// ---------- 3. LinkedIn connections ----------
// A made-up export in LinkedIn's shape: notes above the header, quoted
// fields with commas, and enough rows to need several saved parts.
{
  const head = 'Notes:\n"When exporting your connection data, you may notice that some of the email addresses are missing."\n\nFirst Name,Last Name,URL,Email Address,Company,Position,Connected On\n';
  const people = [
    'Ada,Lovelace,https://www.linkedin.com/in/ada-example,,Acme,"Director, Product",01 Jan 2025',
    'Grace,Hopper,https://www.linkedin.com/in/grace-example,,Acme Rockets Inc,Engineer,02 Jan 2025',
    'Alan,Turing,javascript:alert(1),,Etsy,Designer <b>x</b>,03 Jan 2025',
    'Nobody,Here,,,Ac,PM,04 Jan 2025',
    ',,,,,,',
  ];
  const filler = Array.from({ length: 4000 }, (_, i) => `Person${i},Filler${i},https://www.linkedin.com/in/filler-${i},,Company ${i % 97},Role ${i},05 Jan 2025`);
  const csv = head + [...people, ...filler].join("\r\n") + "\r\n";
  const t = boot();
  const { w, d, store } = t;
  await until(() => w.__stillness?.ready, "boot conn");
  const { parseConnectionsCsv } = w.__stillness;
  assert.equal(parseConnectionsCsv(csv).length, 4004, "blank rows are skipped");
  assert.equal(parseConnectionsCsv("nothing,here\n1,2").length, 0);
  d.getElementById("addName").value = "Acme";
  d.getElementById("addForm").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await until(() => w.__stillness.S.companies.size === 1, "add acme");
  w.location.hash = "#data"; await sleep(20);
  assert.match(d.getElementById("connBox").textContent, /No connections loaded yet/);
  // paste path (the file picker hands the same text to the same import)
  d.getElementById("connPaste").value = csv;
  click(d, "connPasteBtn");
  await until(() => w.__stillness.CONN.list.length === 4004, "import");
  const parts = [...store.keys()].filter((k) => k.startsWith("connections/"));
  assert.ok(parts.length >= 3, "big exports are saved in several parts");
  for (const k of parts) assert.ok(JSON.stringify(store.get(k)).length < 256 * 1024, "each part fits one document");
  assert.equal(store.get("config/connections").count, 4004);
  assert.match(d.getElementById("connBox").textContent, /4,004 connections/);
  // matches on the board and in the drawer, exact and fuzzy, like Stillness
  w.location.hash = "#board"; await sleep(20);
  await until(() => d.querySelector(".card .meta")?.textContent.includes("you know 2 people"), "count on card");
  d.querySelector(".card").click();
  await sleep(20);
  const panel = d.getElementById("panel");
  assert.match(panel.textContent, /People you know there/);
  assert.match(panel.textContent, /Ada Lovelace/);
  assert.match(panel.textContent, /listed at Acme Rockets Inc/);
  assert.doesNotMatch(panel.textContent, /Nobody Here/, "LinkedIn names of 3 characters or fewer only match exactly");
  assert.ok(panel.querySelector('a[href="https://www.linkedin.com/in/ada-example"]'));
  // a reload reads them back from storage
  const t2 = boot({ store });
  await until(() => t2.w.__stillness?.ready, "reboot conn");
  assert.equal(t2.w.__stillness.CONN.list.length, 4004);
  assert.equal(t2.w.__stillness.connectionsFor("Etsy")[0].c.firstName, "Alan");
  // suggestions say who you know
  t2.w.__stillness.S.suggestions = { items: [{ name: "Etsy", website: "https://etsy.com", why: "x" }], at: new Date().toISOString() };
  t2.w.location.hash = "#suggest"; await sleep(20);
  assert.match(t2.d.getElementById("suggList").textContent, /You know 1 person/);
  assert.equal(t2.d.getElementById("suggList").querySelector("a[href^='javascript']"), null);
  // replacing with a small file removes the old parts
  t2.w.location.hash = "#data"; await sleep(20);
  t2.d.getElementById("connPaste").value = head + people[0];
  click(t2.d, "connPasteBtn");
  await until(() => t2.w.__stillness.CONN.list.length === 1, "replace");
  await sleep(30);
  assert.equal([...store.keys()].filter((k) => k.startsWith("connections/")).length, 1);
  // the backup carries them
  click(t2.d, "exportBtn"); await sleep(30);
  assert.equal(JSON.parse(t2.d.getElementById("importText").value).connections.length, 1);
  // clear asks twice, then removes everything
  click(t2.d, "connClear");
  assert.equal(t2.w.__stillness.CONN.list.length, 1);
  click(t2.d, "connClear");
  await until(() => t2.w.__stillness.CONN.list.length === 0, "clear");
  await sleep(30);
  assert.equal([...store.keys()].filter((k) => k.startsWith("connections/") || k === "config/connections").length, 0);
  console.log("app: LinkedIn connections ok");
}
process.exit(0);
