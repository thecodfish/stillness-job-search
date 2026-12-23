# This package compared with hosted Stillness

Hosted Stillness (trystillness.co) runs on Stillness's own Vercel and Supabase and pays for AI. This package runs in the job seeker's own Claude account, on their plan, with a free Supabase project of their own for the job board readers. Checked on Dec 22, 2026 against the Stillness repository at commit 796fa5a.

## The same

| Feature | Hosted Stillness | This package | How it was checked |
|---|---|---|---|
| Rubric from wants and superpowers | Three parallel Sonnet calls: research hints, what I want, what they want | The same three prompts, ported, on the seeker's Claude | App test asserts three calls and the rank-based tiering rule |
| Superpowers from a brain dump of things you love | Two calls, one to find patterns and one to name them, avoiding superpowers already kept, pending or turned down | The same two steps with starter prompts written for this package, which people can change in the app. Expect hosted Stillness's tuned prompts to do better out of the box | App test |
| Domain expertise from a résumé | PDF, Word or text upload, up to 5 MB, then one call | The same file types and limit, read inside the page, with a starter prompt people can change. A new suggestion never replaces the seeker's own words without asking | App test; real PDF and Word files in a browser |
| Two sides, three tiers, four rungs, company vs job scope | Yes | Yes | App test |
| Fit math (side scores with ranges, verdict grid) | `computeSideScore`, `gridVerdict` | Same code, rewritten | Parity test: 20,000 random evaluations match exactly |
| Score labels | Pass, Soft pass, Soft fail, Hard fail | Same | App test |
| Scoring prompt | Scores from the dossier only, with evidence source, confidence, refinement questions, second person | Ported with the same rules | App test (prompt routing, low-confidence handling, questions shown) |
| Company research fields | 13 dossier fields, role-agnostic, 90-day freshness | Same 13 fields and 90 days | App test |
| Job board readers | 49 vendors in `src/lib/ats` | The same files, unchanged, bundled | Readers test (Greenhouse, Lever, Ashby, dead and unsupported boards, a 1,100-role board, name lookup); Supabase test runs them inside the Edge Function |
| Board lookup by name when there's no link | Greenhouse, Ashby, Lever probes | Same | Readers test |
| Kanban stages | Backlog, Feeling out, Applied, Interviewing, Offer, Rejected, Archive | Same | App test |
| Role scoring on job-level criteria | Yes | Yes, for roles that match the seeker's job titles, up to 40 at a time | App test |
| Company suggestions that avoid the board, archived and dismissed companies | Yes | Yes, with web search | App test |
| LinkedIn connections import | Connections.csv from LinkedIn's data export, up to 5 MB, replaces the previous import, with export instructions | Same file, same limit, same replace and clear, same instructions; a paste box too | App test with a made-up 4,004-row export |
| Matching people to companies | Exact name, or one name contains the other (LinkedIn name over 3 characters) | Same code, rewritten | Parity test: 300 random exports parse and match exactly as `src/lib/connections` does |

## Different

| Area | Hosted Stillness | This package | What it means for the seeker |
|---|---|---|---|
| Who pays for AI | Stillness, recovered by the $39 Search Pass | The seeker's Claude plan | Needs Pro or above. A full company pass (research and score) is roughly 100k tokens of their usage; adding 20 or 30 companies in one sitting could reach a Pro plan's five-hour limit. Once there's a rubric, each company added is looked up, researched and scored on its own, one at a time, while the app is open. The queue stops at a usage limit and says so. |
| Research engine | Parallel "pro" deep research, about 9 minutes, $0.10 | Claude with web search, inside the page | Claude in a page can search but can't open a given URL, so dossiers will be shallower. Not yet compared on real companies. |
| Shared research cache | A dossier is researched once and reused by every seeker | None; each seeker researches their own | More of their Claude usage per company. |
| Link discovery | Parallel "lite" plus a shared cache, with a picker when a name is ambiguous | Claude web search; an ambiguous name gets a note, not a picker | |
| Role refresh | Hourly cron, Workday every 5 minutes, reopened-role tracking | Every 5 minutes in batches of 8, so each board about hourly for up to ~90 companies; Workday paced 4 s apart | No reopened-role tracking or per-role save and dismiss yet. |
| Data | Postgres, ~40 tables, any device through the web app | The artifact's database (100 MB, 25,000 documents) plus roles in their Supabase | Works anywhere Claude opens artifacts. Backup and restore are built in. |
| Rubric edits | Per-dimension comments, batch feedback, partial re-score | One free-text "change something", with versions and restore | No inline editing of a rung yet. |
| Wants and superpowers | Brain dump, would-you-rather, automatic follow-ups, merging, suggested edits, two-pager from Google Docs | A superpowers brain dump and suggestions; follow-up questions come when the seeker asks for them, to save their usage. No would-you-rather, merging, suggested edits or two-pager | A little less guided. |
| People you know | Matches show on cards and suggestions, and you can pick one as the company's contact (drag a chip), which feeds the network update and shared lists | Matches show on cards (a count), in each company and on suggestions; no picking a contact | You see who you know, but nothing builds on it yet. |
| Roles kept per company | All open roles | Newest 1,000 per company; the app asks only for titles that match the seeker's job titles, up to 200 | Very large employers can drop older roles. |
| Scheduled anything | Server crons | Only the Supabase readers; Claude work happens when the seeker presses a button | Nothing is researched in the background. |

## Not in this package yet

Story bank, network update and its share links, contacts and activity timeline, the Chrome extension (Capture and Quick Schedule), evaluation history, admin, and billing (not needed).

## Verified live

- The Edge Function, pg_cron schedule, Vault keys and title filter on a real Supabase project, reading Anthropic (Greenhouse), Linear (Ashby), Palantir (Lever), NVIDIA (Workday) and Vercel (found by name).

## Not verified yet

- The file picker inside a Claude artifact, for résumés and LinkedIn connections. If it doesn't open there, the page also takes the file's contents pasted in.
- Loading the PDF reader (PDF.js, from jsDelivr) inside a Claude artifact. If it can't load, the page asks for a Word or text file, or pasted text.

- Claude's real answers to the prompts, ported or starter. The tests use stand-in answers in the same shape.
- The Supabase connector called from inside an artifact, and the exact text format of its replies. The app parses the format the connector returns to Claude Code; the test uses that format.
- Every reader on Supabase's runtime. On Dec 22, 2026 a test project ran the Edge Function with the Greenhouse, Lever, Ashby and Workday readers and lookup by name: all five live boards read, the 5-minute schedule fired on its own, and the publishable key worked as the function key. The other 45 readers are the same code but weren't run live.
- Whether pg_cron activity alone keeps a Free project from being paused.
