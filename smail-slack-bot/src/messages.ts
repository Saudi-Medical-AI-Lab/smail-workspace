// All Slack wording and layout lives here, so the look can be tuned in one place.
// Every message has a plain `text` (used for notifications and screen readers) plus Block Kit blocks.
// Style rule: short sentences, everyday words, say what happened and what to do next.
export type Item = { text: string; detail?: string; image?: string };
export type Msg = { text: string; blocks: any[] };

const md = (text: string) => ({ type: "mrkdwn", text: text.slice(0, 2900) });
const section = (text: string, accessory?: any) => ({ type: "section", text: md(text), ...(accessory ? { accessory } : {}) });
const context = (...parts: string[]) => ({ type: "context", elements: parts.map(md) });
const msg = (text: string, ...blocks: any[]): Msg => ({ text, blocks });
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const bullets = (items: Item[]) => items.map((i) => `• ${esc(i.text)}`).join("\n");

export const working = (stage = "Got it. Working on it…"): Msg => msg(stage, context(`:hourglass_flowing_sand: ${stage}`));

/** What the person can do here. Only the skills that are switched on and allowed for them are listed. */
export const help = (o: { skills?: string[]; meetings?: boolean; agent?: boolean; agentFirst?: boolean } = {}): Msg => {
  if (o.agentFirst) return msg("Hi, I'm SML Bot",
    { type: "header", text: { type: "plain_text", text: "Hi, I'm SML Bot" } },
    section("I'm your SMAIL assistant, powered by Claude, with full access on the SMAIL server, like Claude Code. Just tell me what you need in plain English or Arabic. No special format."),
    { type: "divider" },
    section("*What I can do*\n• *Email:* read and search the SMAIL inbox, draft replies, and send email from the SMAIL account\n• *Drive and Sheets:* find and read files (Docs, Sheets, Excel, PDFs), upload files, create sheets and docs\n• *Website:* change anything (people, news, banner, pages, design). Every website change becomes a private preview, and nothing goes live until someone presses *Approve and publish*\n• *Posters and graphics:* designed here, saved to Drive as PNG and PDF\n• *Anything else on the server:* analysis, scripts, files, research"),
    ...(o.meetings ? [section("*Meeting tasks (automatic)*\nAfter a recorded Zoom meeting I post the task list: who, what, and the deadline when it was said out loud. Nothing is guessed.")] : []),
    { type: "divider" },
    section("*Good to know*\n• Emails and Drive changes happen right away, so be specific. Only website changes wait for Approve.\n• Reply in a thread to continue the same task. I do one task at a time and tell you when others are waiting.\n• `undo` takes back the last website change. `pause` and `resume` stop and restart me.\n• Attach a photo to use the older step-by-step website flow, or start a message with `classic:`."),
    context("Passwords and tokens are never shown in my replies. If a website preview looks wrong, press Decline: nothing goes live."));
  const has = (n: string) => (o.skills ?? []).includes(n);
  const parts: string[] = [
    "*Website* (everyone here)\n" +
    "• `add Sara Ali, mentor, cohort 3, Associate Professor at KFSH` (attach their photo)\n" +
    "• `hide Ann Lee` or `remove Ann Lee`\n" +
    "• `change Tala Jad's name to Tala Alharbi`\n" +
    "• `post news: Cohort 3 applications are open` (add the link)\n" +
    "• `set banner: Applications close May 1`\n" +
    "• `undo` takes back the last change",
  ];
  if (has("poster")) parts.push("*Posters and social graphics*\n• `make a poster for the workshop at LEAP, March 3 2027, Riyadh`\n• Say the look you want (dark and bold, clean and light) and the size: post, square, story, banner, A4 or A3. Arabic works too.\n• If a date or place is missing I ask, I never make one up. You get a preview, and the final PNG after Approve.");
  if (has("sendmail")) parts.push("*Send an email from SMAIL*\n• `email sara@example.org: the meeting moved to Sunday at 3pm`\n• I write it, show you the exact email, and send it only after someone presses *Send this email* and confirms. One recipient per email, plain text, no links except smail.org.sa.");
  if (has("email") || has("drive")) parts.push("*Look things up (read only)*\n" + (has("email") ? "• `check my inbox` or `email: summarize the latest message from Dr Ali` (I can draft a reply, you send it)\n" : "") + (has("drive") ? "• `find the cohort plan in drive` or ask me to summarize a file\n" : "") + "I can read, never change or send.");
  if (o.meetings) parts.push("*Meeting tasks (automatic)*\nAfter a recorded Zoom meeting I post the task list in the meetings channel: who, what, and the deadline when it was said out loud. If nobody was named or no date was said, I leave it empty instead of guessing.");
  if (o.agent) parts.push("*Agent mode (full access, admins only)*\n• `agent: check why the site build is slow and fix it`\n• Claude Code with a shell, files, git and the web on the SMAIL server. It does the work and verifies it, with no Approve step, so be specific and careful.\n• Reply in the same thread to continue the same task. Tokens are hidden from what I post back.");
  return msg("Hi, I'm SML Bot",
    { type: "header", text: { type: "plain_text", text: "Hi, I'm SML Bot" } },
    section("I'm the SMAIL team assistant, powered by Claude. Write to me in this channel in plain English or Arabic. Mention me or just write; I only answer real requests."),
    { type: "divider" },
    ...parts.map((t) => section(t)),
    { type: "divider" },
    section("*How it works*\n1. I tell you what I understood, or ask one short question.\n2. I build a preview.\n3. Someone with permission presses *Approve*. Only then does anything go live or get sent.\n\n*Tips:* reply in the thread to change something, `help` shows this again, approvers can say `pause` and `resume`."),
    context("I can't browse the internet, open anyone else's mailbox, or act without an Approve. If something looks wrong, press Decline: nothing happens."));
};

export function review(job: { id: string; requester: string }, items: Item[], previewUrl: string, opts: { dryRun?: boolean; hours?: number } = {}): Msg {
  const title = items.length > 1 ? `Please check these ${items.length} changes` : "Please check this change";
  const blocks: any[] = [{ type: "header", text: { type: "plain_text", text: title } }];
  for (const it of items.slice(0, 10)) {
    blocks.push(section(`*${esc(it.text)}*${it.detail ? `\n${it.detail}` : ""}`, it.image ? { type: "image", image_url: it.image, alt_text: it.text } : undefined));
  }
  if (items.length > 10) blocks.push(context(`…and ${items.length - 10} more`));
  blocks.push(
    { type: "divider" },
    { type: "actions", block_id: `job:${job.id}`, elements: [
      { type: "button", action_id: "open_preview", text: { type: "plain_text", text: "See preview" }, url: previewUrl },
      { type: "button", action_id: "approve", style: "primary", value: job.id, text: { type: "plain_text", text: "Approve and publish" },
        confirm: { title: { type: "plain_text", text: "Publish this now?" }, text: md("It will go live on the website for everyone."), confirm: { type: "plain_text", text: "Publish" }, deny: { type: "plain_text", text: "Not yet" } } },
      { type: "button", action_id: "decline", style: "danger", value: job.id, text: { type: "plain_text", text: "Decline" } },
    ] },
    context(`Asked by <@${job.requester}>`, "The preview link is private", `Expires in ${opts.hours ?? 24} hours`, ...(opts.dryRun ? [":test_tube: *Test mode:* approving will not publish anything"] : [])),
  );
  return msg(`${title}: ${items.map((i) => i.text).join("; ")}`.slice(0, 300), ...blocks);
}

export function undoCard(job: { id: string; requester: string }, what: string): Msg {
  return msg(`Undo the last change? ${what}`,
    { type: "header", text: { type: "plain_text", text: "Undo the last change?" } },
    section(`:leftwards_arrow_with_hook: ${esc(what)}`),
    { type: "actions", block_id: `job:${job.id}`, elements: [
      { type: "button", action_id: "approve", style: "danger", value: job.id, text: { type: "plain_text", text: "Undo it" },
        confirm: { title: { type: "plain_text", text: "Undo this change?" }, text: md("The website will go back to how it was."), confirm: { type: "plain_text", text: "Undo" }, deny: { type: "plain_text", text: "Cancel" } } },
      { type: "button", action_id: "decline", value: job.id, text: { type: "plain_text", text: "Cancel" } },
    ] },
    context(`Asked by <@${job.requester}>`));
}

export const publishing = (actor: string, items: Item[]): Msg =>
  msg("Publishing…", section(`:rocket: *Publishing…*\n${bullets(items)}`), context(`Approved by <@${actor}>`));

export const live = (actor: string, items: Item[], siteUrl: string): Msg =>
  msg("It's live!", section(`:white_check_mark: *It's live!*\n${bullets(items)}`),
    context(`Approved by <@${actor}>`, `<${siteUrl}|Open the website>`, "Changed your mind? Say `undo`."));

export const publishedWaiting = (actor: string, items: Item[], siteUrl: string): Msg =>
  msg("Published. The website can take a few minutes to show it.", section(`:white_check_mark: *Published*\n${bullets(items)}`),
    context(`Approved by <@${actor}>`, `The website can take a few minutes to show it. <${siteUrl}|Open the website>`));

export const undone = (actor: string, what: string): Msg =>
  msg("Done. The last change was taken back.", section(`:leftwards_arrow_with_hook: *Done. I took back:*\n${esc(what)}`), context(`By <@${actor}>`, "The website will update in a minute or two."));

export const declined = (actor: string, items: Item[]): Msg =>
  msg("Declined", section(`:x: *Declined*\n${items.map((i) => `• ~${esc(i.text)}~`).join("\n")}`), context(`By <@${actor}>`, "Nothing was changed on the website."));

export const dryRunDone = (actor: string, items: Item[]): Msg =>
  msg("Test run only. Nothing was published.", section(`:test_tube: *Test run only. Nothing was published.*\n${bullets(items)}`), context(`Approved by <@${actor}>`, "Turn off test mode to publish for real."));

export const expired = (): Msg =>
  msg("This request expired", section(":hourglass: *This request expired.* Nobody approved it within 24 hours, so I deleted it."), context("Send it again if you still need it."));

export const needInfo = (q: string): Msg => msg(q, section(`:thinking_face: I need one more detail: ${esc(q)}`), context("Reply here and mention me with the answer."));
export const noChange = (): Msg => msg("I couldn't find a website change in that message.", section(":thinking_face: I couldn't find a website change in that message."), context("Say `help` to see what I can do."));
export const failed = (reason: string): Msg => msg(`Nothing was changed. ${reason}`, section(`:warning: *Nothing was changed.*\n${esc(reason)}`));
export const failedGeneric = (): Msg => failed("Sorry, something went wrong on my side. Please try again in a minute.");
export const authDown = (): Msg => failed("I can't read requests right now because my Claude login ran out. I've told the admin.");
export const limitHit = (): Msg => failed("I've hit my usage limit for now. Please try again later, or ask an admin to make the change.");
export const adminAlert = (t: string): Msg => msg(t, section(`:rotating_light: ${t}`));
export const denied = (what: string): string => `:no_entry: ${what}`;

/** "Here is what I understood": shown before anything is built, so the user can confirm or correct. */
export function confirmCard(job: { id: string; requester: string }, understood: string, lines: string[]): Msg {
  return msg(`Is this what you meant? ${understood}`,
    { type: "header", text: { type: "plain_text", text: "Is this what you meant?" } },
    section(`:speech_balloon: ${esc(understood)}`),
    ...(lines.length ? [section(lines.slice(0, 12).map((l) => `• ${esc(l)}`).join("\n"))] : []),
    { type: "actions", block_id: `job:${job.id}`, elements: [
      { type: "button", action_id: "confirm", style: "primary", value: job.id, text: { type: "plain_text", text: "Yes, go ahead" } },
      { type: "button", action_id: "not_quite", value: job.id, text: { type: "plain_text", text: "Not quite" } },
    ] },
    context(`Asked by <@${job.requester}>`, "Nothing is built until you say yes"));
}

/** The request could mean different things: let the user pick one. */
export function choiceCard(job: { id: string; requester: string }, question: string, choices: { label: string; text: string }[]): Msg {
  return msg(question,
    { type: "header", text: { type: "plain_text", text: "Which one do you mean?" } },
    section(`:thinking_face: ${esc(question)}\n\n` + choices.map((c, i) => `*${i + 1}.* ${esc(c.label)}`).join("\n")),
    { type: "actions", block_id: `job:${job.id}`, elements: [
      ...choices.map((c, i) => ({ type: "button", action_id: `choose_${i}`, value: job.id, text: { type: "plain_text", text: c.label.slice(0, 70) } })),
      { type: "button", action_id: "not_quite", value: job.id, text: { type: "plain_text", text: "None of these" } },
    ] },
    context(`Asked by <@${job.requester}>`));
}

export const tellMore = (): Msg => msg("Okay. Tell me what to change.", section(":pencil2: Okay, nothing was changed. Reply in this thread with what you'd like instead, and I'll take another look."));

/** Model text is untrusted: strip links (except the SMAIL site), neutralize mentions via esc(), and cap the length. */
/** Turns the model's markdown into Slack's: **bold** to *bold*, # headings to bold lines, "- " lists to bullets. */
export const slackify = (t: string) => t
  .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
  .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
  .replace(/^[ \t]*[-*][ \t]+/gm, "• ")
  // Slack cannot draw markdown tables: show them as aligned text in a code block
  .replace(/(?:^[ \t]*\|.*\|[ \t]*(?:\n|$))+/gm, (blk) => {
    const rows = blk.split("\n").map((l) => l.trim()).filter((l) => l && !/^\|[\s:|-]+\|$/.test(l)).map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/^\*(.*)\*$/, "$1")));
    const w = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
    return "```\n" + rows.map((r) => r.map((c, i) => c.padEnd(w[i] ?? 0)).join("  ").trimEnd()).join("\n") + "\n```\n";
  });
/**
 * A reply that contains a markdown table becomes real Slack blocks: text, a native table block, text.
 * Returns null when there is no table, or it is too big for one message (the caller then shows it as aligned text).
 */
export function withTable(raw: string): { text: string; blocks: any[] } | null {
  const row = /^\s*\|.*\|\s*$/, sep = /^\s*\|[\s:|-]+\|\s*$/;
  const lines = raw.split("\n");
  const s = lines.findIndex((l, i) => row.test(l) && sep.test(lines[i + 1] ?? ""));
  if (s < 0) return null;
  let e = s + 2;
  while (e < lines.length && row.test(lines[e])) e++;
  const rows = [lines[s], ...lines.slice(s + 2, e)].map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/\*+|`/g, "")));
  const cols = rows[0].length;
  if (rows.length > 100 || cols > 20 || rows.flat().join("").length > 9000) return null;
  const before = slackify(lines.slice(0, s).join("\n")).trim(), after = slackify(lines.slice(e).join("\n")).trim();
  if (before.length > 2900 || after.length > 2900) return null;
  const numeric = (i: number) => rows.slice(1).every((r) => /^[+\-−]?[\d.,]+\s*[%×x]?$|^(n\/a|—|-)?$/i.test(r[i] ?? ""));
  const table = { type: "table", rows: rows.map((r) => Array.from({ length: cols }, (_, i) => ({ type: "raw_text", text: r[i] || "—" }))),
    column_settings: Array.from({ length: cols }, (_, i) => (i > 0 && numeric(i) ? { align: "right" } : {})) };
  const blocks: any[] = [];
  if (before) blocks.push(section(before));
  blocks.push(table);
  if (after) blocks.push(section(after));
  return { text: [before, rows.map((r) => r.join(" | ")).join("\n"), after].filter(Boolean).join("\n"), blocks };
}

export function cleanReply(text: string, max = 600): string {
  return text
    .replace(/https?:\/\/\S+/gi, (u) => (/^https:\/\/smail\.org\.sa(\/|$)/i.test(u) ? u : ""))
    .replace(/\bwww\.\S+/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .slice(0, max);
}
export const chat = (text: string): Msg => { const t = esc(cleanReply(text)) || "Hi! I'm here to help with the SMAIL website."; return msg(t, section(t)); };

/** A live checklist: shows the person what the bot is doing right now. */
export const STEPS = [
  "Got your message",
  "Claude is reading your request",
  "Building the change on a private copy",
  "Making your preview link",
];
export function progress(current: number, detail?: string, steps: string[] = STEPS): Msg {
  const lines = steps.map((label, i) =>
    i < current ? `:white_check_mark: ${label}` : i === current ? `:hourglass_flowing_sand: *${label}…*${detail ? `\n      _${esc(detail)}_` : ""}` : `:white_large_square: ${label}`);
  return msg(`${steps[Math.min(current, steps.length - 1)]}…`, section(lines.join("\n")), context("Nothing is sent or published until someone approves"));
}

export const alreadyDone = (): Msg => msg("The website is already like that.", section(":ok_hand: The website is already like that, so there's nothing to change."));

/** Review card for a non-website skill (the preview itself, such as an image, is uploaded in the thread). */
export function skillReview(job: { id: string; requester: string }, label: string, items: Item[], approveText: string): Msg {
  return msg(`${label}: ${items.map((i) => i.text).join("; ")}`.slice(0, 300),
    { type: "header", text: { type: "plain_text", text: `${label}: please check` } },
    ...items.slice(0, 8).map((it) => section(`*${esc(it.text)}*${it.detail ? `\n${esc(it.detail)}` : ""}`)),
    { type: "actions", block_id: `job:${job.id}`, elements: [
      { type: "button", action_id: "approve", style: "primary", value: job.id, text: { type: "plain_text", text: approveText },
        // A second click, so one stray press can never send or save anything.
        confirm: { title: { type: "plain_text", text: "Are you sure?" }, text: { type: "mrkdwn", text: `*${approveText}* now? This cannot be undone.` }, confirm: { type: "plain_text", text: approveText }, deny: { type: "plain_text", text: "Not yet" } } },
      { type: "button", action_id: "decline", style: "danger", value: job.id, text: { type: "plain_text", text: "Decline" } },
    ] },
    context(`Asked by <@${job.requester}>`, "Nothing is sent or published until someone approves"));
}
export const skillDone = (actor: string, what: string): Msg => msg(`Done: ${what}`, section(`:white_check_mark: ${esc(what)}`), context(`Approved by <@${actor}>`));
export const skillDiscarded = (actor: string): Msg => msg("Declined", section(":x: *Declined.* Nothing was sent or saved."), context(`By <@${actor}>`));

/** The task list from a meeting, posted automatically into the tasks channel. */
/** Task text comes from a transcript, which anyone in the meeting can influence: no clickable links, no mentions. */
const bare = (t: string) => cleanReply(t).replace(/<[^>]*>/g, "");   // no links, no markup, no <!channel> or <@user>
const plain = (t: string) => esc(bare(t));
export function meetingTasks(rawTitle: string, date: string, tasks: { title: string; owner: string | null; due_text: string | null; due: string | null; evidence: string; dictated: boolean }[], others = 0, platform?: string): Msg {
  const title = bare(rawTitle);
  const lines = tasks.map((t, i) =>
    `*${i + 1}. ${plain(t.title)}*\n      :bust_in_silhouette: ${t.owner ? plain(t.owner) : "_nobody assigned yet_"}   :calendar: ${t.due_text ? plain(t.due_text) + (t.due ? ` (${t.due})` : "") : "_no deadline said_"}`);
  const quotes = tasks.map((t, i) => `${i + 1}. “${plain(t.evidence)}”`).join("\n");
  return msg(`Tasks from ${title}: ${tasks.length}`,
    { type: "header", text: { type: "plain_text", text: `Tasks from: ${title}`.slice(0, 150) } },
    section(lines.join("\n\n").slice(0, 2900)),
    ...(others ? [context(`${others} other possible task${others === 1 ? "" : "s"} were mentioned but not read out, so I left them off.`)] : []),
    context(`${plain(date)}${platform ? " · " + plain(platform) : ""}`, tasks.some((t) => t.dictated) ? "Taken from the list read out at the end" : "Picked from the conversation", "Owners and deadlines are left empty when they were not clearly said"),
    ...(quotes ? [{ type: "context", elements: [md(`_What was said:_\n${quotes}`.slice(0, 2900))] }] : []));
}
export const meetingNoTasks = (title: string): Msg => msg(`No tasks found in ${bare(title)}`, section(`:ok_hand: I listened to *${plain(title)}* and found no tasks to follow up.`));
export const meetingFailed = (title: string): Msg => msg(`Could not read ${bare(title)}`, section(`:warning: I couldn't turn *${plain(title)}* into tasks. The transcript is saved with the notetaker; ask an admin to retry.`));
