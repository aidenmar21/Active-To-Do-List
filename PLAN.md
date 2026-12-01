# Wajo To-Do — Plan

## Goal
A simple to-do app where every task is sent to the Wajo AI API, which:
1. **Categorizes** it into one of three buckets
2. **Acts** on it: completes it outright, prepares everything it can, or gives you a short tip

| Bucket | Meaning | What the AI produces |
|---|---|---|
| **Wajo does it** (`ai_do`) | The outcome *is* text/information — write, draft, summarize, plan, brainstorm, calculate, translate, explain | The finished deliverable, marked **Ready for review** |
| **Wajo helps** (`ai_assist`) | Ends in a real-world action only you can take — send, book, pay, call, sign, buy, submit | Drafts, scripts, checklists, what to bring/know — you finish the last step |
| **On you** (`you_do`) | Physical or personal — exercise, chores, errands, being somewhere | A short tip at most |

**Honesty rule:** the AI only produces text. It never sends, books, buys or calls anything, and the UI never claims it did. "Done by AI" cards say *Ready for review*; you mark them complete.

## Unknowns
- **No public docs for "Wajo AI" were found.** The provider is a single swappable function
  (`complete({system, user}) → string`) with configurable base URL, auth header, model, and
  optional JSON mode. Default assumption: an OpenAI-compatible `/chat/completions` endpoint.
  Once the key + a docs link or sample curl are available, the adapter gets adjusted if needed.

## Architecture
Zero dependencies — Node 22 built-ins only (`http`, `fetch`, `fs`, `node:test`).

```
server.js            HTTP server: static files + JSON API, background job queue
lib/config.js        Loads .env (key never leaves the server)
lib/provider.js      Wajo API client: timeout, retries on 429/5xx, robust JSON extraction
lib/demo.js          Offline demo provider (rule-based) so the app works before a key exists
lib/agent.js         Prompts + pipeline: categorize → execute, validation, fallbacks
lib/store.js         JSON file store, atomic writes (temp file + rename)
public/              index.html, styles.css, app.js (vanilla, no build step)
test/                stub-server tests of the client + end-to-end workflow tests
scripts/smoke.js     `npm run smoke` — runs the mixed task list against the LIVE API
```

### API
- `GET /api/tasks`, `POST /api/tasks` (one or many titles), `PATCH /api/tasks/:id`, `DELETE /api/tasks/:id`
- `POST /api/tasks/:id/rerun` (optionally with a forced category)
- `GET /api/status` (mode: demo/live, model — never the key), `POST /api/status/test` (test connection)

### Pipeline (per task)
`queued → categorizing → working → ready` (or `error`, with retry)
1. Categorize call → `{category, reason, confidence}`; invalid output is retried once, then falls back to `ai_assist`.
2. Execute call with a category-specific prompt → `{summary, deliverable (markdown), steps[], needs_from_you[]}`.
3. Concurrency limited to 2; tasks stuck mid-flight on restart are re-queued.

### UI / UX
- One input; paste several lines to add several tasks at once.
- Three sections (columns on desktop, stacked on mobile) with counts.
- Live status per card; expand to see the deliverable (safe markdown), checklist, "needs from you".
- Actions: Copy, Mark done, Re-run, Move to another bucket (re-runs), Delete.
- Filters: Active / Done / All. Banner showing Demo vs Live mode + Test connection.
- Light/dark, keyboard friendly, responsive.

## Verification
- **Now (no key):** stub-server tests feed the real client clean JSON, fenced JSON, prose-wrapped JSON,
  invalid categories, 401, 429, timeouts. End-to-end tests run the mixed task list through the server in demo mode.
  Browser check of the UI at desktop + mobile widths, bulk paste, override + re-run.
- **After the key:** `npm run smoke` runs the same mixed list against the live API and prints a
  category/result table. Categorization quality is **unverified until then** — demo mode is rules, not AI.

## Setup for the key
Copy `.env.example` → `.env`, set `WAJO_API_KEY` (and base URL/model per Wajo's docs), restart.
