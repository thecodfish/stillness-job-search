# Stillness job search

Stillness helps you figure out what you want from your next job, turns that into a fit rubric, and scores every company you're looking at against it. This version runs entirely in your own Claude account, on your own Claude plan. There is no Stillness server, no account to make and nothing to pay Stillness.

## Set it up

You need a paid Claude plan (Pro, Max, Ultra, Team or Enterprise) and either Claude Code or the Claude app, on a computer or a phone. For open roles you also need a free Supabase account and organization, connected to Claude; Claude walks you through it, and you can sign up with your Claude login. Paste this into Claude:

```
Clone https://github.com/thecodfish/stillness-job-search and set up Stillness for me by following its SETUP.md. I may not have a Supabase account yet.
```

Claude creates the Stillness app as an artifact in your account, tells you where to start, and offers to set up the job board readers in a free Supabase project of your own.

## What's in it

| Part | What it does |
|---|---|
| `app/index.html` | The app. One artifact page: your wants and superpowers, your rubric, a board of companies with research, fit scores, open roles and the people you know there, and suggestions. Your data lives in the artifact's own database. |
| `readers/` | Stillness's readers for Greenhouse, Lever, Ashby, Workday and about 45 other job boards, bundled as one Node command (`readers/dist/readers.mjs`) with no dependencies. |
| `supabase/` | The readers as a Supabase Edge Function, plus a migration with a private `stillness` schema, the SQL functions the app calls and a pg_cron schedule (every five minutes). Fits the Free plan. |
| `SETUP.md` | Instructions Claude follows to set all of this up, and to update it later. |
| `tests/` | Tests for the app and the readers. See `tests/README.md`. |
| `docs/COMPARISON.md` | What this version does and doesn't do compared with the hosted Stillness. |

## How it works

- **Claude, on your plan.** The page asks Claude to draft your lists from a brain dump, suggest superpowers from the things you love, write up your domain expertise from your résumé, build your rubric, research each company with web search, score fit, score open roles and suggest companies. Claude asks you to allow this the first time. Each request uses your own Claude usage.
- **Your data stays in your account.** It's stored in the artifact's database in your Claude account. The page has a backup you can copy and restore.
- **Prompts you can change.** The prompts that suggest superpowers and domain expertise are starters. Change them in the app, under **Your data**, and updates keep your version. To change what new users start with, edit `STARTERS` in `app/index.html`.
- **Your résumé.** Upload a PDF, Word or text file. The page reads it and sends the text to Claude on your plan. The text is saved only in the artifact.
- **People you know.** Load the Connections.csv from your LinkedIn data export under **Your data**. The board, each company and each suggestion show who you know there, matched the same way as hosted Stillness. The file is read in the page and saved only in the artifact.
- **Open roles.** A web page inside Claude can't load other websites, so the job board readers run in your own free Supabase project every five minutes. The app sends your company list there and reads roles back through your Supabase connector in Claude, so refreshing roles uses none of your Claude usage. Without Supabase, each company has a **Search the web** button instead.

## Run the readers yourself

```sh
node readers/dist/readers.mjs --url https://jobs.lever.co/<company>
node readers/dist/readers.mjs boards.json > roles.json   # [{ "id", "name", "atsUrl", "website" }]
node readers/dist/readers.mjs --vendors
```

To change a reader, edit `readers/src/ats/` and run `npm run build` in `readers/`. That rebuilds both the command and the Edge Function's copy. Push the change to GitHub, then ask Claude to update Stillness by following SETUP.md. If you work in a fork, tell Claude to load the readers from your fork.

## License

GNU Affero General Public License v3.0 (AGPL-3.0-only); the full text is in `LICENSE`. You can use, change and share this code. If you share a changed version, or let other people use it over a network, for example as a website, you have to make your version's source available under the same license.

The job board readers come from Stillness. Some were written from what career-ops (MIT) documents about vendors' public endpoints; no career-ops code is included, and its notice is in `readers/THIRD_PARTY_NOTICES.md`.
