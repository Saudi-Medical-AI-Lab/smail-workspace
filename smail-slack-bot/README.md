<p align="center">
  <img src="../assets/smail-logo.svg" alt="SMAIL logo" width="280">
</p>

# smail-slack-bot

Slack -> preview -> Approve/Decline -> live, for smail.org.sa. Reuses `../smail-mcp/src` (schema, guards, ContentService, GitHubRepo). The repo holds both folders; `deploy/deploy.sh user@host` pulls it on the server. The bot refuses to start if the sibling is missing.

## Flow
The bot reads every message in its channel (no @mention needed) and stays silent on chat that is not a site request. Replies in a thread keep the earlier messages as context. `@sml-bot add Sara Ali, mentor cohort 3, KFSH` (+ photo) -> the Claude CLI (subscription token, no tools) turns the text into JSON operations -> validated by smail-mcp -> committed to branch `slack/<id>` -> PR opened -> preview at `PREVIEW_BASE_URL/<slug>/` -> Approve squash-merges to `main` (GitHub Pages publishes) / Decline deletes branch, PR and preview. `@sml-bot undo` reverts the last bot commit (with a confirm card). `@sml-bot pause|resume` (approvers).

## Plain words in, confirmed action out
1. The bot turns any plain message into a structured list of edits (Claude, no tools).
2. **Unclear?** If it could mean different things (two people with one name, mentor or student, hide or remove), it shows buttons with each clear reading: "Which one do you mean?"
3. **Clear?** It first says what it understood in one sentence, with a short list, and waits for **Yes, go ahead** or **Not quite**. Nothing is built until then. (Turn this off with `CONFIRM_FIRST=0`.)
4. Only then does it build the preview, and a person still has to press **Approve** before anything goes live.

## You can see what it is doing
- 👀 appears on your message the moment the bot has it (needs the `reactions:write` permission), and turns into ✅ when it has answered, 💬 when it is waiting for your "Yes", or ❌ if something failed.
- A live checklist in the thread shows the stage: message received, Claude reading the request, building the change on a private copy (with what is being applied), making the preview link. It ends in the preview card.

## More skills (switched off until you list them)
`SKILLS_ENABLED=poster,email,drive`, for named Slack users only. Every skill uses the same flow: Claude (no tools) returns JSON, code checks it and prepares a preview, a person presses Approve, and one action happens.
- **poster:** brand template with the SMAIL logo, English or Arabic (right to left), rendered to an image; preview in the thread, final file on Approve.
- **email / drive:** read only (Gmail and Drive read scopes, no send, share or edit code exists). They show a summary or a draft in Slack for a person to use.
- **meetings to tasks:** Recall.ai tells the bot when a transcript is ready (`/recall/webhook`, signature and age checked). Claude extracts tasks (owner and deadline stay empty unless clearly said; tasks need a quote from the transcript; tasks read out at the end win), and one post goes to `MEETINGS_CHANNEL_ID`. A repeated webhook posts nothing twice. Check extraction quality with `npx tsx scripts/eval-extract.mts`.

## Privacy and data handling (not legal advice)
- **What is stored:** the bot keeps request text, the preview summary, and an audit trail (who asked, confirmed, approved, declined, when). It never stores transcripts, emails, Drive files or images: those are read, used, and dropped. Meeting tasks keep only the task text, a short quote, and a hash key to avoid duplicates.
- **Audit log:** append-only, and each row includes a hash of the previous one, so an edited or removed row is detected. Check it with `db.verifyAudit()`.
- **Data leaves the country:** transcripts, emails and messages are sent to Anthropic (Claude) and, for meetings, to Fathom or Recall.ai. Under Saudi PDPL that is likely a cross-border transfer. Tell meeting participants a notetaker is present, keep access narrow, and check the current PDPL text and SDAIA guidance (the implementing rules were under consultation in late 2026).
- **Least access:** Gmail and Drive are read-only. The model has no tools, no files, no tokens and no internet. Nothing is sent, shared or published without a person pressing Approve (the only automatic post is the meeting task list, into one Slack channel, with links and mentions removed).

Design references: Meta's "Agents Rule of Two" (never combine untrusted input, private data, and the power to act), "CaMeL" (keep untrusted data out of control flow), and "The Attacker Moves Second" (prompt-level defenses fail against adaptive attackers, so limits live in code).

## Untrusted input (prompt injection, SQL injection)
Based on the OWASP LLM01 guidance and the "lethal trifecta" / agent design-patterns work (Willison; Beurer-Kellner et al.): the model has no tools, files, tokens or internet, so even a successful injection can only produce text or a list of edits. Those edits are re-validated by code, limited to allowed files, shown to a person, and need Approve. Replies are plain text with links removed (except smail.org.sa) and mentions neutralized. Messages aimed at other people are ignored. The database uses bound parameters only, and the one dynamic part (column names in `update`) is checked against a fixed list.

## Safety rules (enforced in code)
- Only users in `REQUESTER_USER_IDS` may ask (`*` = everyone in the private channel); only `APPROVER_USER_IDS` may Approve/Decline (`*` = everyone in the channel, so keep the channel private). One channel only.
- The model has no tools and cannot touch files. Its JSON is re-validated; the branch diff must only touch `data/*.json` and `images/<folder>/*` or the job is discarded.
- Slack signature checked by Bolt; events deduped by `event_id`; double clicks cannot double-approve.
- Slack token is only ever sent to `*.slack.com`. Images are magic-byte checked, re-encoded and capped at 800px / 5 MB.
- Pending approvals expire after 24 h. Every action is in the `audit` table.
- Site mirrors stay in sync automatically: `staff.html` JSON-LD gets/loses a Person per staff member (hand-written entries are never rewritten), `llms.txt` counts follow `people.json`, and the homepage counters read `data-stat` from the data.
- Previews rewrite root-absolute links (`/`, `/#about`) to stay inside `/<slug>/`. This happens on the preview copy only.

## Setup on the droplet
1. Create an Ubuntu 24.04 Droplet, then as root run `sh deploy/provision.sh bot.example.com preview.example.com` (installs Node, Caddy, the Claude CLI, firewall, user and folders).
2. Push your changes to GitHub, then run `deploy/deploy.sh user@droplet` from your laptop (the server pulls `main` into `/opt/smail/`, runs `npm ci`, installs and restarts the service).
3. DNS: `bot.` and `preview.` A records. Install `deploy/Caddyfile`, `systemctl reload caddy`.
4. Create the Slack app from `deploy/slack-manifest.yaml`; invite the bot to the channel; copy tokens and user IDs.
5. Login once on a laptop: `claude setup-token`; put the value in `/etc/smail-slack-bot.env` (chmod 600) with the rest of `deploy/.env.example`.
6. `deploy.sh` installs and starts the service. Start with `DRY_RUN=1`; set it to `0` after a clean rehearsal.

## Runbook
- "Claude login expired" alert: run `claude setup-token` on a laptop, update `CLAUDE_CODE_OAUTH_TOKEN`, `systemctl restart smail-slack-bot`.
- Bot misbehaving: `@sml-bot pause`, or `systemctl stop smail-slack-bot`. Bad change already live: `@sml-bot undo`, or revert the squash commit on GitHub.
- Tests: `npm test`. Typecheck: `npm run typecheck`.

> Part of [smail-workspace](../README.md). Code is MIT licensed (see [LICENSE](../LICENSE)); the SMAIL name, logo and member photos are not covered ([NOTICE](../NOTICE)).
