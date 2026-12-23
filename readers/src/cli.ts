// Stillness job board readers, run as a command.
//
// The readers in ./ats are Stillness's own adapters (Greenhouse, Lever,
// Ashby, Workday and ~50 more). This file runs them for a list of companies
// and prints one JSON document that the Stillness artifact reads.
//
// Usage:
//   node dist/readers.mjs boards.json > roles.json
//   node dist/readers.mjs --url https://jobs.lever.co/acme
//
// boards.json: [{ "id": "company id", "name": "Acme", "atsUrl": "https://...", "website": "https://..." }]
// A company with no atsUrl is looked up by name on Greenhouse, Ashby and Lever.

import { readFileSync } from "node:fs";
import { readBoard, listAdapters, WORKDAY_GAP_MS, type Board, type BoardResult } from "./read";

async function main() {
  const args = process.argv.slice(2);
  let boards: Board[];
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

  const results: Record<string, BoardResult> = {};
  let lastWorkday = 0;
  for (const b of boards) {
    if (!b || !b.id || !b.name) continue;
    if (/myworkdayjobs|workday/i.test(b.atsUrl ?? "")) {
      const wait = lastWorkday + WORKDAY_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastWorkday = Date.now();
    }
    results[b.id] = await readBoard(b);
    process.stderr.write(`${b.name}: ${results[b.id].status} ${results[b.id].roles.length}\n`);
  }
  process.stdout.write(JSON.stringify({ format: "stillness-roles", version: 1, generatedAt: new Date().toISOString(), boards: results }));
}

main().catch((e) => {
  process.stderr.write(String(e instanceof Error ? e.stack : e) + "\n");
  process.exit(1);
});
