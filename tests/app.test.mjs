// Drives app/index.html in jsdom with a stand-in for Claude's artifact
// runtime (db, sample, mcp) and walks the whole job-search loop:
// brain dump -> lists -> superpowers -> resume and domain -> rubric -> add company -> links -> research ->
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
  const snap = (id, v) => ({ id, exists: v !== undefined, data: () => (v === undefined ? undefined : deepFreeze(structuredClone(v))), metadata: { fromCache: false, hasPendingWrites: false } });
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
    if (calls.hook) await calls.hook(prompt, opts);
    if (prompt.includes("free-form brain dump")) return { wants: ["Remote-first team", "Total comp over 220k", "Real product craft"], donts: ["No crypto"] };
    if (prompt.includes('{"questions":["..."]}')) return { questions: ["What makes a rulebook good?"] };
    if (prompt.includes('{"patterns":[')) return { patterns: [{ pattern: "Across these, you keep turning a mess into rules people can follow.", from: ["e1", "e2", "e99"] }, { pattern: "You keep making things for a room of people.", from: ["e3"] }, { pattern: "Made up.", from: ["nope"] }] };
    if (prompt.includes('{"superpowers":[')) return { superpowers: [{ id: "p0", title: "Ambiguity to a plan", text: "You turn fuzzy problems into plans." }, { id: "p1", title: "Plays to the room", text: "You read a group and adjust." }, { id: "p7", title: "Never sent", text: "x" }] };
    if (prompt.includes('"text":"...","reasoning"')) return { title: "Marketplaces", text: "Two-sided marketplaces with creators on one side.", reasoning: "Groups <b>A</b> and B were both marketplaces." };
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
const type = (d, id, text) => { const el = d.getElementById(id); el.value = text; for (const k of ["input", "change"]) el.dispatchEvent(new d.defaultView.Event(k, { bubbles: true })); };
// Claude's database hands back data that is frozen all the way down.
const deepFreeze = (v) => { if (v && typeof v === "object") { Object.values(v).forEach(deepFreeze); Object.freeze(v); } return v; };
const click = (d, id) => d.getElementById(id).dispatchEvent(new d.defaultView.MouseEvent("click", { bubbles: true }));

// ---------- 1. full loop inside Claude ----------
{
  const t = boot();
  const { w, d, store, calls } = t;
  await until(() => w.__stillness?.ready, "boot");
  const S = w.__stillness.S;

  // brain dump -> lists
  w.location.hash = "#profile"; await sleep(20);
  type(d, "braindump", "I want a remote-first team that pays well and cares about craft. No crypto.");
  click(d, "draftBtn");
  await until(() => S.profile.wants.length === 3, "draft lists");
  assert.equal(S.profile.powers.length, 0, "superpowers come from what they love, not from what they want");
  assert.ok(store.get("config/profile"), "profile saved to the artifact database");

  // things they love -> patterns -> suggested superpowers
  type(d, "loves", "Board games\nWriting house rules");
  click(d, "proposeBtn"); await sleep(30);
  assert.ok(!calls.some((c) => c.prompt.includes('{"patterns":[')), "asks for at least three things first");
  type(d, "loves", "Board games\n- Writing house rules\n\nHosting dinners\nboard games");
  assert.equal(JSON.stringify(w.__stillness.evidenceFrom(d.getElementById("loves").value).map((e) => e.text)), JSON.stringify(["Board games", "Writing house rules", "Hosting dinners"]), "bullets, blanks and repeats are cleaned up");
  assert.equal(w.__stillness.evidenceFrom("I love board games. I host dinners! I write rules.").length, 3, "a paragraph works too");
  click(d, "askMe");
  await until(() => /rulebook/.test(d.getElementById("loveQ").textContent), "follow-up question");
  click(d, "proposeBtn");
  await until(() => S.profile.proposals.length === 2, "suggested superpowers");
  const find = calls.find((c) => c.prompt.includes('{"patterns":[')).prompt;
  assert.match(find, /\[e2\] Writing house rules/);
  assert.ok(find.startsWith(w.__stillness.STARTERS.patterns.text), "the starter prompt is what gets sent");
  const shape = calls.find((c) => c.prompt.includes('{"superpowers":[')).prompt;
  assert.match(shape, /\[p0\] Across these/);
  assert.doesNotMatch(shape, /Made up/, "a pattern with no real evidence is dropped");
  assert.equal(S.profile.proposals[0].evidence.length, 2, "made-up evidence ids are dropped");
  assert.equal(S.profile.powers.length, 0, "nothing joins the list until they keep it");
  d.querySelector("[data-keep]").click();
  await until(() => S.profile.powers.length === 1, "keep");
  d.querySelector("[data-drop]").click();
  await until(() => S.profile.dismissedPowers.length === 1, "not me");
  assert.equal(S.profile.powers[0].title, "Ambiguity to a plan");
  d.querySelector("[data-pedit]").click();
  d.getElementById("epText").value = "I turn fuzzy problems into plans.";
  d.querySelector("[data-psave]").click();
  await until(() => S.profile.powers[0].text.startsWith("I turn"), "edit a superpower");
  // asking again tells Claude what's kept and what was turned down
  click(d, "proposeBtn");
  await until(() => calls.filter((c) => c.prompt.includes('{"superpowers":[')).length === 2 && !d.getElementById("proposeBtn").disabled, "ask again");
  const again = calls.filter((c) => c.prompt.includes('{"patterns":['))[1].prompt;
  assert.match(again, /- Ambiguity to a plan: I turn fuzzy problems into plans\./);
  assert.match(again, /not me[\s\S]*- Plays to the room/);
  assert.equal(S.profile.proposals.length, 0, "the same superpowers aren't suggested twice");

  // resume file -> domain expertise
  const file = (name, text) => ({ name, size: text.length, type: "", text: async () => text, arrayBuffer: async () => { throw new Error("unused"); } });
  const { uploadResume } = w.__stillness;
  await uploadResume(file("cv.doc", "x".repeat(100)));
  assert.match(d.getElementById("resumeErr").textContent, /docx/);
  assert.equal(S.profile.resume, "", "a file that can't be read changes nothing");
  await uploadResume(file("cv.txt", "Product Manager, Etsy. Ran the seller side of a two-sided marketplace."));
  assert.equal(S.profile.domain.title, "Marketplaces");
  assert.equal(d.getElementById("domTitle").value, "Marketplaces");
  assert.match(calls.find((c) => c.prompt.includes('"text":"...","reasoning"')).prompt, /## Résumé\nProduct Manager, Etsy/);
  assert.match(d.getElementById("domainWhy").innerHTML, /&lt;b&gt;A/, "Claude's reasoning is never rendered as markup");
  type(d, "domText", "My own words.");
  await uploadResume(file("cv2.txt", "Product Manager, Etsy. Ran the seller side of a two-sided marketplace."));
  assert.equal(S.profile.domain.text, "My own words.", "a new resume doesn't replace what they wrote");
  assert.ok(S.profile.domainSuggestion);
  d.getElementById("domUse").click(); await sleep(20);
  assert.match(S.profile.domain.text, /creators/);

  // typing isn't lost when another part of the page redraws
  d.getElementById("roleKw").value = "product manager, product lead";
  d.getElementById("roleKw").dispatchEvent(new w.Event("input", { bubbles: true }));
  d.getElementById("newWant").value = "Fourth"; click(d, "addWant");
  assert.equal(d.getElementById("roleKw").value, "product manager, product lead");
  S.profile.wants.pop();
  click(d, "saveProfile"); await sleep(20);
  assert.equal(store.get("config/profile").roleKeywords, "product manager, product lead");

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

  // with a rubric in place, research and scoring follow on their own
  d.querySelector(`[data-open="${acme.id}"]`).click();
  await until(() => d.getElementById("evalBtn"), "drawer");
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
// ---------- 4. editing after a reload ----------
// What the database returns is read-only, so every edit to loaded data has to
// work on a copy. (Keep did nothing after a reload when it didn't.)
{
  const sp = (id) => ({ id, title: "Title " + id, text: "Text " + id, reasoning: "Why", evidence: ["a"] });
  const store = new Map([["config/profile", { braindump: "", loves: "a\nb\nc", wants: [{ id: "w1", text: "Remote" }, { id: "w2", text: "Pay" }], donts: [{ id: "n1", text: "Gambling" }], powers: [], proposals: [sp("p1"), sp("p2"), sp("p3")], dismissedPowers: [], domain: { title: "", text: "" } }]]);
  const saved = () => store.get("config/profile");
  const t = boot({ store });
  const { w, d } = t;
  await until(() => w.__stillness?.ready, "boot saved");
  w.location.hash = "#profile"; await sleep(20);
  d.querySelector('[data-keep="p1"]').click();
  await until(() => saved().powers.length === 1 && saved().proposals.length === 2, "keep after a reload");
  assert.match(d.getElementById("powers").textContent, /Title p1/);
  d.querySelector('[data-drop="p2"]').click();
  await until(() => saved().dismissedPowers.length === 1, "not me after a reload");
  d.querySelector('[data-undrop="p2"]').click();
  await until(() => saved().powers.length === 2, "keep after all");
  d.querySelector('[data-pedit="p1"]').click();
  d.getElementById("epTitle").value = "Mine"; d.querySelector('[data-psave="p1"]').click();
  await until(() => saved().powers[0].title === "Mine", "edit after a reload");
  d.querySelector('[data-up="1"]').click();
  await until(() => saved().wants[0].text === "Pay", "reorder after a reload");
  d.querySelector('[data-del="donts:0"]').click();
  await until(() => saved().donts.length === 0, "remove after a reload");
  d.getElementById("newWant").value = "Craft"; click(d, "addWant");
  await until(() => saved().wants.length === 3, "add after a reload");
  console.log("app: edits after a reload ok");
}
// ---------- 5. new companies are researched and scored on their own ----------
{
  const rung = { STRONG_PASS: "a", PASS: "b", SOFT_FAIL: "c", HARD_FAIL: "d" };
  const rubric = { version: 1, createdAt: new Date().toISOString(), hints: [], dimensions: [{ id: "d1", name: "Remote", side: "what_i_want", tier: 1, scope: "company", rungs: rung, evidence: "" }, { id: "d2", name: "Craft", side: "what_they_want", tier: 1, scope: "company", rungs: rung, evidence: "" }] };
  const add = (t, name) => { t.d.getElementById("addName").value = name; t.d.getElementById("addForm").dispatchEvent(new t.w.Event("submit", { bubbles: true, cancelable: true })); };
  const kind = (p) => p.includes("Find the official links") ? "links" : p.includes("research dossier") ? "research" : p.includes("You are scoring how well") ? "score" : "other";
  const cancelled = (o) => new Promise((_, no) => o.signal.addEventListener("abort", () => no({ code: "cancelled" })));
  const byName = (t, n) => [...t.w.__stillness.S.companies.values()].find((c) => c.name === n);
  const start = async (store, hook) => { const calls = []; calls.hook = hook; const t = boot({ store, calls }); await until(() => t.w.__stillness?.ready, "boot queue"); return t; };
  const scored = (t, n) => { const c = byName(t, n); return c && t.store.get("evals/" + c.id); };

  // without a rubric: links only
  let t = await start(new Map());
  add(t, "Solo"); await until(() => byName(t, "Solo")?.linksStatus === "done", "links only"); await sleep(40);
  assert.equal(t.calls.map((c) => kind(c.prompt)).join(), "links");

  // several at once: each gets all three steps, one company at a time
  let running = 0, most = 0;
  t = await start(new Map([["config/rubric", rubric]]), async (p) => { if (!["research", "score"].includes(kind(p))) return; most = Math.max(most, ++running); await sleep(15); running--; });
  for (const n of ["One", "Two", "Three"]) add(t, n);
  await until(() => /Finding links|Researching/.test(t.d.getElementById("autoText").textContent), "progress");
  await until(() => ["One", "Two", "Three"].every((n) => scored(t, n)), "all scored");
  await until(() => !t.w.__stillness.AUTO.ctl, "queue empties");
  assert.equal(most, 1, "one company at a time");
  for (const k of ["links", "research", "score"]) assert.equal(t.calls.filter((c) => kind(c.prompt) === k).length, 3, k);
  await sleep(20);
  assert.ok([...t.store.entries()].every(([k, v]) => !k.startsWith("companies/") || !v.auto), "nothing left in line");
  assert.ok(t.d.getElementById("bulkBtn").classList.contains("hide"), "no leftover work to offer");

  // one bad answer doesn't hold up the rest; notes being typed survive redraws
  let release; const gate = new Promise((r) => (release = r));
  t = await start(new Map([["config/rubric", rubric]]), async (p) => { if (kind(p) !== "research") return; await gate; if (p.includes("Bad")) throw { code: "invalid_json" }; });
  add(t, "Bad"); add(t, "Good");
  await until(() => byName(t, "Good") && t.d.querySelector(`[data-open="${byName(t, "Good").id}"]`), "added");
  t.d.querySelector(`[data-open="${byName(t, "Good").id}"]`).click();
  t.d.getElementById("notes").value = "Ask about remote";
  release();
  await until(() => scored(t, "Good"), "the next one still runs");
  await until(() => !t.w.__stillness.AUTO.ctl, "done");
  assert.equal(byName(t, "Bad").auto, "failed");
  assert.match(t.d.getElementById("board").textContent, /Couldn't finish/);
  assert.equal(t.d.getElementById("notes").value, "Ask about remote", "typing survives redraws");

  // a usage limit stops the queue and says so
  t = await start(new Map([["config/rubric", rubric]]), async (p) => { if (kind(p) === "research") throw { code: "rate_limited", reason: "usage_limit" }; });
  add(t, "A"); add(t, "B");
  await until(() => /usage limit/.test(t.d.getElementById("autoText").textContent), "limit note");
  await sleep(40);
  assert.equal(t.calls.filter((c) => kind(c.prompt) === "research").length, 1, "it doesn't keep trying");
  assert.match(t.d.getElementById("bulkBtn").textContent, /score 2 more/);

  // Stop, then adding another starts again
  let block = true;
  t = await start(new Map([["config/rubric", rubric]]), async (p, o) => { if (block && kind(p) === "research") await cancelled(o); });
  add(t, "A"); add(t, "B");
  await until(() => t.calls.some((c) => kind(c.prompt) === "research"), "research started");
  block = false; click(t.d, "autoStop"); add(t, "C");
  await until(() => scored(t, "C"), "works after Stop");
  assert.ok(!scored(t, "A") && !scored(t, "B"), "stopped ones stay stopped");

  // removed during research: it doesn't come back
  let go; const wait = new Promise((r) => (go = r));
  t = await start(new Map([["config/rubric", rubric]]), async (p) => { if (kind(p) === "research") await wait; });
  add(t, "Gone"); await until(() => t.calls.some((c) => kind(c.prompt) === "research"), "research started");
  t.d.querySelector("[data-open]").click(); click(t.d, "delBtn"); click(t.d, "delBtn"); await sleep(20);
  go(); await until(() => !t.w.__stillness.AUTO.ctl, "queue ends"); await sleep(30);
  assert.equal([...t.store.keys()].filter((k) => /^(companies|dossiers|evals)\//.test(k)).length, 0);

  // closed halfway: the next visit finishes the work
  t = await start(new Map([["config/rubric", rubric]]), async (p) => { if (kind(p) === "research") await new Promise(() => {}); });
  add(t, "Later"); await until(() => t.calls.some((c) => kind(c.prompt) === "research"), "research started");
  const t2 = await start(t.store);
  await until(() => scored(t2, "Later"), "picked up again");
  console.log("app: automatic research and scoring ok");
}
// ---------- 6. people can change the starter prompts ----------
{
  const t = boot({ store: new Map([["config/profile", { loves: "Chess\nMaps\nRadios", wants: [], donts: [], powers: [], proposals: [], dismissedPowers: [], domain: {} }]]) });
  const { w, d, store, calls } = t;
  await until(() => w.__stillness?.ready, "boot prompts");
  const box = (win, k) => win.document.querySelector(`[data-p="${k}"]`);
  w.location.hash = "#data"; await until(() => box(w, "patterns"), "prompt editor");
  const { STARTERS } = w.__stillness;
  assert.equal(box(w, "patterns").value, STARTERS.patterns.text);
  box(w, "patterns").value = "Only look for patience. <b>";
  box(w, "questions").value = "What do you collect?";
  d.querySelector('[data-psaveas="patterns"]').click();
  await until(() => store.get("config/prompts")?.patterns, "saved");
  assert.equal(box(w, "questions").value, "What do you collect?", "saving one keeps what's typed in another");
  d.querySelector('[data-psaveas="questions"]').click();
  await until(() => store.get("config/prompts")?.questions, "saved questions");
  // their version survives a reload, is what Claude gets, and keeps the app's own format
  const t2 = boot({ store, calls });
  await until(() => t2.w.__stillness?.ready, "reboot prompts");
  t2.w.location.hash = "#profile"; await sleep(20);
  assert.equal(t2.d.getElementById("loveQ").textContent, "What do you collect?");
  click(t2.d, "proposeBtn");
  await until(() => t2.w.__stillness.S.profile.proposals.length === 2, "suggested with their prompt");
  const sent = calls.find((c) => c.prompt.includes('{"patterns":[')).prompt;
  assert.ok(sent.startsWith("Only look for patience. <b>"));
  assert.match(sent, /\[e1\] Chess/);
  // and there's a way back
  t2.w.location.hash = "#data"; await sleep(20);
  t2.d.querySelector('[data-preset="patterns"]').click();
  await until(() => !store.get("config/prompts").patterns, "reset");
  assert.equal(box(t2.w, "patterns").value, STARTERS.patterns.text);
  click(t2.d, "exportBtn"); await sleep(30);
  assert.equal(JSON.parse(t2.d.getElementById("importText").value).prompts.questions, "What do you collect?", "backups carry their prompts");
  console.log("app: editable prompts ok");
}
process.exit(0);
