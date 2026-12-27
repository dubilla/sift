<!-- BEGIN shared-doctrine: synced from ~/.dotfiles/agents/craft.md — edit there, run agents-sync -->

# First Principle: Vertical Slices

Every change must deliver end-to-end user value. Never build a layer (schema, API, sync) without the corresponding UI that makes it visible and useful to the user.

- Bad: "Add subtasks table and sync logic" (user sees nothing)
- Good: "Add subtasks that sync from Asana and display as a checklist on the task detail page"

A feature is not done until the user can see it and interact with it. If a story doesn't change what the user experiences, it's not a story. When planning work, always ask: "What will the user see or do differently after this ships?" If you can't answer that, the scope is wrong.

# Copy
Once a project has an established voice, write user-facing copy yourself in that voice and let me edit it. Don't ask me for wording.

# Dev Setup

## Dev logs
If a project runs a long-lived dev server, it should log that server's output to `logs/dev.log` so the agent can read it without running the server. (Skip this for projects with no dev server — static-output builds, one-shot CLIs, libraries.)

Setup (once per project):
```bash
mkdir -p logs && touch logs/dev.log
echo '/logs' >> .gitignore
```

Then wrap the project's actual dev runner — whatever it is — in the shape `truncate -s 0 logs/dev.log && <runner> 2>&1 | tee logs/dev.log`, and wire it into wherever that project launches dev (an npm script, a Rake task, a Makefile target, a Procfile, or just the documented command). The `<runner>` is the real command for the stack, with any proxy/wrapper (portless, ngrok, cloudflared, doppler run, dotenv-cli, foreman, …) kept in front of it:

```bash
next dev                        # Next.js
jekyll serve                    # Jekyll
bin/rails server                # Rails
portless run next dev           # wrapped
```

The `tee` must sit on the outermost command so all wrapper + child output is captured. If a project has a dev server but no logging set up, remind the user.

# Code & Commit Standards
- Only commit working code: typecheck, lint, and tests must pass first.
- Commit messages are one line, no body. Never add AI co-author trailers.
- Expect PRs to be rebase-merged: each commit lands on the default branch as-is. Fold fixup and review-response commits into the commit they fix before the PR merges.
- Commit messages and PR titles/descriptions describe the current state only, as though nothing else will ever change. Never write "temporarily", "for now", "until X", "ahead of the next PR", or a follow-ups section. Plans go in the chat, not in git history.
- Don't write comments explaining code changes; git holds that history.
- Internal services: if/else. External services: try/catch.
- Clickable elements always get `cursor: pointer` / `cursor-pointer`.
- Schema changes go through the project's migration system, never raw SQL.
- Tests never hardcode IDs; assume auto-increment is non-sequential.
- NEVER run or recommend `vercel env pull .env.local` (it overwrites local env). Pull to `.env.production` or back up first.
- New projects: Drizzle for simple apps, Prisma for complex data models. Otherwise use what the project uses.
- Commit whenever a step works: typecheck, lint and tests pass. A slice can take one commit or many; each commit stands on its own, since PRs are rebase-merged.

# Routing
Next.js idioms first; where Next is unopinionated, Rails naming. API: HTTP verbs in `route.js` on `/api/resources[/id]`. Pages: `/resources`, `/resources/new`, `/resources/[id]`, `/resources/[id]/edit`. No `/update`, `/create`, `/view`, `/delete` segments.

# What belongs in a repo's AGENTS.md
A repo's AGENTS.md says what the code is and how it should be written: stack, conventions, commands, gotchas. It is read by every agent that works in the repo, including unattended ones, so it never says how a session runs: when to ask, when to check in, how to name branches, or when to push, open or merge PRs. Those rules live in the user's own agent config.

<!-- END shared-doctrine -->

# Diagnosing production: `sift` CLI and Vercel logs

When a user reports "sync stopped", "nothing is getting tagged", or similar, check production health before reading code:

```bash
npm run sift -- login                      # once; browser sign-in, token saved to ~/.config/sift/credentials (0600)
npm run sift -- health                     # last 24h for *your* account: last sync, emails ingested, tagged/untagged, corrections, integration tasks
npm run sift -- health --since 7d --json   # machine-readable; --since takes 30m / 24h / 7d (max 30d)
npm run sift -- emails                     # recent emails (last 24h): id, date, inbox/archived/deleted, tags, linked tasks; no subject/from/snippet
npm run sift -- emails --untagged --since 7d --limit 100 --json   # why isn't this getting tagged? (also --archived | --deleted, max --limit 200)
npm run sift -- email <id>                 # one email (Sift id or Gmail message id): tags w/ source+confidence, corrections, activity log, integration tasks
npm run sift -- email <id> --show-content --json   # opt in to subject/from/snippet/task names; content is omitted by default, only ask for it when you need it
npm run sift -- classify <id> --dry-run --json      # rerun the current classifier on one email and compare with its tags; saves nothing
npm run -s sift -- token                   # prints the saved token for the current SIFT_API_URL, for connecting an MCP client (below); it reads your mail, so keep it out of the repo
npm run sift -- logout                     # revokes the token server-side and deletes it locally
```

- `health` only ever shows the signed-in user's own data (`GET /api/diagnostics/health`, behind `withAuth`). It answers "is the pipeline producing results?", not "why did it fail?". Read its `warnings` first.
- Every classification path (foreground sync, background sync, `POST /api/emails/classify`) stores the latest attempt on the email: `classification_attempted_at`, `classification_outcome` (`tagged` | `no_match` | `skipped` | `error`), and `classification_reason` (truncated to 500 chars; the error message for `error`/`skipped`). Only the latest attempt is kept, not a history. Without `OPENAI_API_KEY`, the sync paths record `skipped`; `POST /api/emails/classify` returns a 500 and records nothing.
- `health` reports classification `attempted` / `never_attempted` / `errored` for emails ingested in the window, plus the top error messages. "Never attempted" means sync ingested the email but never reached the classifier (the 58f027d failure mode); it warns once such emails are over 15m old and have no tag. Emails ingested before attempts were recorded also count as never attempted, but tagged ones don't trigger the warning.
- `email <id>` shows "Last classification attempt" (time, outcome, reason). The reason for `tagged`/`no_match` comes back only with `--show-content`, because it can quote the email; error and skipped reasons are always shown.
- `classify <id> --dry-run` (`POST /api/diagnostics/emails/[id]/classify`) runs learned patterns, the rule engine and the LLM (in that order) through the same `classifyRow` that sync uses, and writes no tag, correction or attempt. It runs the server's code and `OPENAI_API_KEY`, so to check a classifier fix, run `npm run dev` against a database that holds the email and set `SIFT_API_URL=http://localhost:3003`. The reason is always returned and can quote the email. Learned patterns come from your corrections, so a corrected email, and ones like it, can come back with source `pattern`. An LLM answer can differ between runs. It exits 1 if the classifier failed.
- `SIFT_API_URL` picks the server (default: production). Use `SIFT_API_URL=http://localhost:3003` against `npm run dev`, or a preview deployment URL. Logins are stored per URL. Deployments behind Vercel deployment protection can't be reached; the CLI says so.
- Over SSH, `login` prints the sign-in URL instead of opening a browser. Open it on your own machine. It ends on a `127.0.0.1` page that can't load: copy that page's full address, paste it into the waiting terminal and press Enter. The code in it works once and expires after 5 minutes.
- Exit code is non-zero when not logged in or the token is expired/revoked. Run `sift login` again.

For the *why* (exceptions, stack traces, cron/sync failures), use runtime logs. `sift health` doesn't expose them:

```bash
vercel logs <deployment-url>          # stream runtime logs for a deployment
vercel logs <deployment-url> --json   # structured, for grepping
```

## Connecting Claude Code or Codex to your inbox (MCP)

`POST /api/mcp` is an MCP server (stateless streamable HTTP, code in `lib/mcp/`). Once connected, ask "Look at my Archivable emails and give me a summary. Which ones can we archive in bulk?", then "Archive the first three of those," "Send Latent Space and Levels.fyi to Reader, then archive them," "That's not archivable, it's a quick action," or "Make a task to verify my insurance from the Ascent PT email, due Friday." `sift_list_tags` and `sift_list_threads` only read, and return the stored snippet, never the full body. `sift_archive_threads` archives in Sift and Gmail. There is no undo tool, but archived mail stays in Gmail's All Mail. `sift_correct_tag` moves one thread to another tag and teaches Sift to tag similar mail that way. `sift_create_task` creates one task from an email in the task manager chosen in Settings (Asana, Todoist or Crew), with a link back to the email. `sift_save_to_reader` sends the full content of chosen emails to the user's Readwise Reader library and returns their Reader links, never the body.

Add `https://siftapp.vercel.app/api/mcp` to any client that supports MCP sign-in (OAuth), such as a claude.ai or ChatGPT connector. It opens Sift, where you sign in with Google and approve the app. Settings > Connected apps lists what's connected and disconnects it.

```bash
claude mcp add --transport http --scope user sift https://siftapp.vercel.app/api/mcp   # then /mcp in Claude Code to sign in
codex mcp add sift --url https://siftapp.vercel.app/api/mcp                            # then: codex mcp login sift
```

How sign-in works (`lib/oauth/`, `app/api/oauth/`, `app/oauth/`, `app/.well-known/`):

- Clients find the endpoints from the 401's `WWW-Authenticate` header and the `/.well-known` metadata, then register themselves (`POST /api/oauth/clients`). Registration is open to anyone and grants nothing. Names are self-chosen, so the approval page shows where access is sent.
- Clients are public: no client secret, and PKCE (S256) is required. Redirects must be HTTPS or loopback HTTP; the port is ignored for loopback.
- Codes last 5 minutes and work once. Access tokens (`sift_mcp_`) last an hour and work only on `/api/mcp`; never accept them in `withAuth`. Refresh tokens rotate and last 90 days. Reusing a code, or a refresh token more than a minute after it was used, revokes the connection.
- Problems with a sign-in request show on Sift's page. Don't redirect them to the client: that would make Sift an open redirector.
- `app/api/oauth/oauth.test.ts` runs the real queries and migrations on PGlite, an in-process Postgres.

For a client without OAuth, paste a token from `npm run sift -- login` instead. It works on the whole API, not just MCP:

```bash
claude mcp add --transport http --scope user sift https://siftapp.vercel.app/api/mcp --header "Authorization: Bearer $(npm run -s sift -- token)"
```

- For a local server, use `http://localhost:3003/api/mcp` and run `token` with `SIFT_API_URL=http://localhost:3003`.
- `-s` keeps npm's banner out of the token.
- Never use `--scope project`: it writes the token to `.mcp.json` in the repo.
- With a pasted token, a 401 means it expired (90 days) or was revoked. `sift login` gets a new one. For Claude Code, run `claude mcp remove --scope user sift` and add it again.
- The server shares its thread query with the inbox (`lib/services/thread-list.ts`), so totals match the inbox for the same tag and search. A thread matches a tag when any of its messages has it, but archiving takes the whole thread: compare `messagesWithRequestedTag` with `unarchivedMessageCount`.
- `sift_list_tags` and the first page of `sift_list_threads` sync from Gmail before reading (`refreshInbox` in `lib/services/sync.ts`), unless a sync finished in the last 2 minutes. They wait up to 20 seconds for new mail to be fetched and tagged; the rest finishes in `waitUntil`, within the route's `maxDuration`. Results carry `lastSyncedAt`, `emailsAwaitingTag` and, when something is missing, `syncWarning`. A failed sync never fails the read.
- `refreshInbox` and the web app's background sync share `syncInboxPage`, which skips emails Sift already has before fetching their details. It looks back a day past `last_synced_at` and passes Gmail epoch seconds: Gmail reads a calendar date as midnight Pacific time. Sync only adds emails, so mail archived in Gmail stays in Sift's inbox.
- `sift_archive_threads` takes 1 to 100 explicit `{ threadId, latestEmailId }` items from `sift_list_threads`, never a tag or search. A thread whose latest unarchived email is no longer `latestEmailId` is skipped as `changed`. `listThreads` and `archiveListedThreads` (`lib/services/archive.ts`) must pick the latest email in the same order (`date DESC, id DESC`), or unchanged threads get skipped.
- `sift_correct_tag` takes one `{ threadId, latestEmailId, tag }`, re-tags the thread's unarchived emails, and skips it as `changed` on the same terms as archiving. `similarWithDifferentTag` counts the similar inbox emails it left alone. It and the web app's correction route share `lib/services/correct-tag.ts`.
- Corrections teach through `patternClassify`, which runs before the built-in rules; the newest matching correction wins. A match needs the same sender plus the same List-Id; when neither email has a List-Id, it needs a similar subject instead (`lib/services/similarity.ts`). `classification_corrections` has one row per email and tag, so correcting an email back to an earlier tag updates that row and its `corrected_at`.
- `sift_create_task` returns the email's existing task in that task manager (`already_exists`) instead of making a second one. It and the task routes for Asana, Todoist and Crew create tasks through `lib/services/create-task.ts`, which checks that the email belongs to the caller. The routes always create a new task, and also accept one with no email.
- `sift_save_to_reader` takes 1 to 20 explicit `latestEmailId`s, archived or not, never a tag or search. It and the web app's Save to Reader button build the document in `lib/services/save-to-reader.ts`. The document's URL is the Gmail thread link, and Reader keeps one document per URL, so saving again, or saving another message from the thread, returns the existing document (`alreadyInReader`). Reader allows 50 saves a minute; the tool waits out a 429 only if that fits its 25-second budget, and otherwise reports the remaining emails as `failed`. `maxDuration` on the route has to cover that budget plus one Gmail and one Reader timeout.
- Every tool sets its own `annotations`. A tool that changes anything sets `readOnlyHint: false`, and `destructiveHint: true` if it can't be undone here, so clients can ask for approval.
- Senders, subjects and snippets are written by strangers. A tool that returns them must include `UNTRUSTED_CONTENT_WARNING` in its description.

# Links in this email

`extractEmailLinks` (`lib/utils/email-links.ts`) lists an email's readable links in the browser. The Save button sends one to `POST /api/reader/save`.

- Many providers wrap every link in a click tracker. If the destination can be read from the URL, the link is unwrapped. If not, click links on `CLICK_REDIRECTORS` are kept and marked `tracked`, and other tracker, ad and analytics links are dropped.
- Never request a tracked link when an email is opened: the sender would record a click, and a one-click unsubscribe link would fire. `resolveArticleUrl` (`lib/services/resolve-link.ts`) follows it only when the user clicks Save.
- `resolveArticleUrl` only requests hosts and paths on `CLICK_REDIRECTORS`, and never the article itself. That is its SSRF protection: don't add a host whose DNS customers control, or a path that can unsubscribe.
- When the article can't be found, the route returns a 422 and saves nothing, so Reader never gets a tracker URL. beehiiv answers servers with a Cloudflare challenge, so its links are on `BROWSER_ONLY_REDIRECTORS` and get no Save button.

# Unsubscribing

Sync parses `List-Unsubscribe` (`parseListUnsubscribe` in `lib/services/gmail.ts`) into `emails.has_unsubscribe` and `emails.unsubscribe_url`, preferring a web link over `mailto:`. The row's unsubscribe button and the `u` shortcut open that target in a new tab, then archive the whole thread.

- A web link opens the sender's page. A `mailto:` link opens a prefilled Gmail compose window, and the user presses Send. Sift never sends it: the address and text are written by a stranger, so the user sees them first. Only the link's first address is used, and its `cc` and `bcc` are dropped (`lib/utils/unsubscribe.ts`).
- Call `window.open` before any `await`, or the browser blocks the tab as a popup. With `noopener` it always returns `null`, so a blocked tab can't be detected.
- `POST /api/emails/[id]/unsubscribe` with `{ "openedInClient": true }` archives the thread and logs `unsubscribe`. Without it, the server requests web links itself, archives only that email, and returns `mailto:` links as `requiresMailto` without archiving.
- `u` acts only on a highlighted email, unlike `e`, `t` and `r`, which fall back to the first one. It ignores key repeat, so holding it can't unsubscribe from a whole list.
