# Wajo To-Do

A simple to-do list modeled on the iPhone Reminders app, with one matte yellow accent and light and dark mode. You see one plain list. In the background, Wajo quietly sorts each task into one of three kinds and does what it can:

- **Tasks Wajo can finish itself** (the outcome is text or information): Wajo does it and checks it off. It moves to Completed, labelled "Done by Wajo". Tap it to see the result.
- **Tasks you have to finish** (send, book, pay, call): Wajo prepares a draft or script plus a step checklist. The row shows "Wajo prepared this". When you tick the last step, the task checks itself off.
- **Personal or physical tasks**: these stay as plain to-dos.

Tap **New To-Do** (or the empty space under the list) to type a task. Press return to start the next one. **Tap a task’s text to edit it** in place; if Wajo hasn’t finished the task yet, it re-does it in the background for the new wording. Tap the **ⓘ** on any task to open Details. There you can see what Wajo wrote or prepared, copy it, and add an optional **Date** or **Time**. Tapping Date slides open a calendar, and picking a day sets it. Tapping Time slides open a scroll wheel covering one day, 12:00 AM to 11:59 PM, with every minute. Rolling the hours past 11 flips AM/PM by itself, and you can flip AM/PM yourself too. The time is set when the wheel settles, and Done closes it. Tap × to remove either one. A time with no date means today. Dates show under the task ("Today, 6:00 PM", "Tomorrow"), overdue ones turn a soft terracotta, and Wajo sees the due date when it drafts. Completed tasks are hidden behind "Show", as in Reminders. To delete a task, swipe left, or open Details and tap Delete. The sun/moon button switches the theme, and your choice is remembered.

Wajo only produces text. It never sends, books or buys anything for you.

### Colors

The palette is designed for comfortable reading. The full reasoning is at the top of `web/styles.css`.
- **No pure white or black:** warm paper (#F7F4EE) and warm charcoal (#1F1D1A). Body text sits at about 13:1 contrast instead of a glaring 21:1, still far above the 7:1 accessibility bar.
- **Warm undertone:** every neutral is tinted toward the yellow's hue so the colors read as one family.
- **One accent:** a single matte ochre-yellow, used only for things that carry meaning (60-30-10 rule).
- **Readable text:** gray and yellow text both pass 4.5:1.

## Run it

```bash
npm start
```

Then open http://localhost:4870. Node 20 or newer is needed. There are no dependencies to install.

## Add your Wajo API key

1. Copy `.env.example` to `.env`.
2. Set `WAJO_API_KEY` and `WAJO_BASE_URL`. Both are required. There is no default URL, so your key is never sent to a guessed address.
3. Check `WAJO_CHAT_PATH`, `WAJO_MODEL` and `WAJO_AUTH_HEADER` against Wajo's docs. The defaults assume an OpenAI-compatible chat-completions API.
4. Restart. The header pill should now say **Live**. Click it to test the connection.
5. Run `npm run smoke` to send the mixed sample list to the live API and print a results table.

Until a key is set, the app runs in **Demo mode**. It uses offline keyword rules and template results, not AI.

## Tests

```bash
npm test
```

There are 25 tests:
- **Client tests** run the real API client against a stub server. They cover clean, fenced and wrapped JSON, invalid categories, 401, 429, 5xx, timeouts and unreachable hosts.
- **Workflow tests** run the whole server end to end in demo mode.

## Files

| Path | What it does |
|---|---|
| `server.js` | HTTP server, JSON API, live updates (SSE), job queue |
| `lib/agent.js` | Prompts and the categorize → execute pipeline |
| `lib/provider.js` | Wajo API client (all settings configurable) |
| `lib/demo.js` | Offline demo engine |
| `lib/store.js` | JSON file storage in `data/tasks.json` |
| `web/` | The UI (vanilla HTML/CSS/JS) |
| `scripts/smoke.js` | Live API check |

## Running on Vercel without your computer

- **Tasks are saved** in a private Vercel Blob store (one JSON file), so they stay until you delete them or press Clear.
- **Fo keeps working with no tab open.** A GitHub Actions schedule (`.github/workflows/keep-fo-working.yml`) calls `/api/cron` about every 10 minutes. Each run starts to-dos that are due, checks on the ones Fo is working on, and saves the results. While the app is open, it also does this on every visit.
- **No shared secret.** GitHub signs a short-lived identity token for each run. The app accepts it only from this repo's `main` branch and that workflow (`CRON_GITHUB_REPOSITORY_ID` and `CRON_GITHUB_OWNER_ID` on Vercel).
- **A to-do is never sent to Fo twice**, even when two runs overlap. A run first saves its claim on the task, and only the run whose claim was stored talks to Fo. Work that gets cut off by Vercel's time limit is resumed by asking Fo for its reply, never by sending the task again.
- **Caveat:** GitHub's schedules are best effort and can run 5–15 minutes late. GitHub also pauses them after 60 days with no commits to the repo; re-enable it on the repo's Actions tab.
