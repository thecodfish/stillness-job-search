// Checks that the artifact's fit math matches Stillness's own
// (computeSideScore + gridVerdict in src/lib/agents/company-evaluator.ts)
// over 20,000 random evaluations. Needs a bundle of the Stillness code:
//   STILLNESS_EVALUATOR=/path/to/company-evaluator.bundle.mjs node tests/parity.test.mjs
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ref = await import(process.env.STILLNESS_EVALUATOR);
const dom = new JSDOM(readFileSync(join(root, "app/index.html"), "utf8"), { runScripts: "dangerously", url: "https://x.example/" });
const t = Date.now();
while (!dom.window.__stillness?.ready && Date.now() - t < 3000) await new Promise((r) => setTimeout(r, 10));
const { sideScore, verdict } = dom.window.__stillness;
const SC = ["STRONG_PASS", "PASS", "SOFT_FAIL", "HARD_FAIL"];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
for (let n = 0; n < 20000; n++) {
  const dims = Array.from({ length: 1 + Math.floor(Math.random() * 12) }, () => ({
    name: "x", side: pick(["what_i_want", "what_they_want"]), tier: pick([1, 2, 3]), score: pick(SC), confidence: pick(["high", "high", "low"]), reasoning: "",
  }));
  for (const side of ["what_i_want", "what_they_want"]) {
    assert.equal(JSON.stringify(sideScore(dims, side)), JSON.stringify(ref.computeSideScore(dims, side)));
  }
  const a = ref.computeSideScore(dims, "what_i_want"), b = ref.computeSideScore(dims, "what_they_want");
  assert.equal(verdict(a, b), ref.gridVerdict(a, b));
}
console.log("parity: 20,000 random evaluations match Stillness");

// LinkedIn connections: same parse and same matches as Stillness's
// src/lib/connections (parse.ts, match.ts), when that bundle is given.
if (process.env.STILLNESS_CONNECTIONS) {
  const cref = await import(process.env.STILLNESS_CONNECTIONS);
  const { parseConnectionsCsv, connectionsFor, CONN } = dom.window.__stillness;
  const words = ["Acme", "acme", "Acme Inc", "Rocket", "Labs", "AI", "Co", "  Stripe ", "Stripe, Inc.", "N/A", "Self-employed", "Google", "Alphabet", ""];
  for (let n = 0; n < 300; n++) {
    const rows = Array.from({ length: 1 + Math.floor(Math.random() * 40) }, (_, i) =>
      [pick(["Ada", "", "Jo"]), pick(["Lee", "", "\"Smith, Jr.\""]), "https://www.linkedin.com/in/p" + i, "", pick(words), pick(["PM", "\"Director, Product\"", ""]), "01 Jan 2025"].join(","));
    const csv = (Math.random() < 0.5 ? "Notes:\n\"stuff\"\n\n" : "") + "First Name,Last Name,URL,Email Address,Company,Position,Connected On\n" + rows.join(pick(["\n", "\r\n"]));
    const mine = parseConnectionsCsv(csv), theirs = cref.parseConnectionsCsv(csv);
    assert.equal(JSON.stringify(mine), JSON.stringify(theirs));
    const idx = cref.buildConnectionMatchIndex(theirs.map((c, i) => ({ id: String(i), firstName: c.firstName, lastName: c.lastName, companyNameRaw: c.company, position: c.position, linkedinUrl: c.url })));
    // rebuild the page's index from the same list
    dom.window.__stillness.CONN.list = mine; dom.window.__stillness.rebuildConnIndex();
    for (const name of words) {
      const a = connectionsFor(name).map((m) => [m.c.firstName, m.c.lastName, m.c.company, m.exact]);
      const b = cref.matchCompanyAgainstIndex(name, idx).map((m) => [m.connection.firstName, m.connection.lastName, m.connection.companyNameRaw, m.matchType === "exact"]);
      assert.equal(JSON.stringify(a), JSON.stringify(b), "match for " + JSON.stringify(name));
    }
  }
  console.log("parity: 300 random LinkedIn exports parse and match the same as Stillness");
}
process.exit(0);
