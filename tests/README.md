# Tests

```sh
npm install            # jsdom, postgres and esbuild
node tests/readers.test.mjs
node tests/app.test.mjs
DATABASE_URL=postgres://postgres@localhost:5432/postgres node tests/supabase.test.mjs   # a throwaway database
```

- `readers.test.mjs` runs the bundled readers with the network replaced by vendor-shaped responses (Greenhouse, Lever, Ashby, a dead board, an unsupported board, a 1,100-role board and a company found by name). It checks the output the app reads, the 1,000-role cap (newest kept), and that every bundled reader is present.
- `app.test.mjs` loads `app/index.html` in jsdom with a stand-in for Claude's artifact runtime (database, Claude calls, connectors) and walks the whole loop: brain dump to lists, superpowers suggested from things they love (both prompts, made-up evidence dropped, keep, turn down, edit, ask again), a résumé file to domain expertise, editing after a reload, the queue that researches and scores new companies, changing the starter prompts, rubric (three parallel calls, as in Stillness), a rubric change with versions kept, adding a company, links, research, fit score, connecting a Supabase project, the company list sent to it, roles read back through the Supabase connector (in the connector's real reply format), role scores filtered by job title and kept on the live roles, "Read job board now", archiving a company so it stops being read, suggestions, backup and restore into an empty artifact, the page opened outside Claude, and LinkedIn connections: a made-up 4,004-row export with LinkedIn's notes above the header, saved in parts under the document limit, matches on the card, in the company and on suggestions, reload, replace, backup and clear.
- `supabase.test.mjs` runs the Supabase side for real on plain Postgres: the migration (twice), the SQL functions the app calls (including the job-title filter, whole words only), the Edge Function itself with the network replaced, a failed read keeping the last good roles, `run_now` queueing the function with the Vault key, link changes and archived companies, names with quotes and dollar signs, and that the `anon` and `authenticated` roles can't reach the schema. `tests/supabase/shim.sql` stands in for pg_cron, pg_net and Vault.
- `parity.test.mjs` checks the fit math against Stillness's own code over 20,000 random evaluations, and, given a second bundle, LinkedIn parsing and matching over 300 random exports. It needs bundles of Stillness's `src/lib/agents/company-evaluator.ts` and `src/lib/connections/{parse,match}.ts`:

  ```sh
  STILLNESS_EVALUATOR=/path/to/company-evaluator.bundle.mjs STILLNESS_CONNECTIONS=/path/to/connections.bundle.mjs node tests/parity.test.mjs
  ```

These tests use stand-ins. Things only real accounts can check: Claude's answers to the real prompts, the Supabase connector called from inside an artifact, and the file picker inside an artifact. The Edge Function and four readers were run on a live Supabase project in December 2026 (see docs/COMPARISON.md).
