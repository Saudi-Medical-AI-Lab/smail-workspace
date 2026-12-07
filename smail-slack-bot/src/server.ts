import { App, LogLevel } from "@slack/bolt";
import { loadConfig } from "./config";
import { keepAppTokenFresh } from "./githubapp";
import { checkSiblings } from "./preflight";
import { openDb, type Job } from "./db";
import { normalizeImage, downloadSlackFile } from "./images";
import { approve, choose, confirm, decline, newJobId, notQuite, runJob, type Notifier } from "./worker";
import { enabledSkills, routeSkill, skillUsers } from "./skills/index";
import { AGENT_PREFIX, AgentError, agentUsers, callRunner, chunk, slackSafe, stripAgentPrefix } from "./agent";
import { refreshStaging, submitAgentSiteChanges } from "./agentsite";
import { processMeeting } from "./meetings/pipeline";
import { fetchMeeting } from "./meetings/recall";
import { parseFathomMeeting } from "./meetings/fathom";
import { verifyWebhook } from "./meetings/webhook";
import { isTrivial, makeLimiter, runClaude } from "./parser";
import type { Attachment } from "./apply";
import * as M from "./messages";
import type { Msg } from "./messages";

checkSiblings();
const c = loadConfig();
await keepAppTokenFresh(c);
const db = openDb(c.dbPath);
// SLACK_API_URL is for local testing against a fake Slack only.
// Recall.ai tells us when a meeting transcript is ready. Only active when RECALL_WEBHOOK_SECRET is set.
const readBody = (req: any, max = 1_000_000) => new Promise<string>((resolve, reject) => {
  let body = ""; req.on("data", (d: Buffer) => { body += d; if (body.length > max) { reject(new Error("too large")); req.destroy(); } }); req.on("end", () => resolve(body)); req.on("error", reject);
});
const app = new App({ token: c.slackBotToken, signingSecret: c.slackSigningSecret, logLevel: LogLevel.INFO, port: c.port,
  customRoutes: [...(c.fathomWebhookSecret ? [{ path: "/fathom/webhook", method: ["POST"], handler: async (req: any, res: any) => {
    let raw = ""; try { raw = await readBody(req, 5_000_000); } catch { res.writeHead(413).end(); return; }
    if (!verifyWebhook(req.headers, raw, c.fathomWebhookSecret)) { res.writeHead(401).end(); return; }
    res.writeHead(200).end("ok");
    const id = String(req.headers["webhook-id"] ?? req.headers["svix-id"] ?? "");
    if (!db.firstSeen("fathom:" + id) || !c.meetingsChannelId) return;
    try {
      const got = parseFathomMeeting(JSON.parse(raw));
      if (!got) return;
      await processMeeting({ db, claudeBin: c.claudeBin, post: async (m) => { await app.client.chat.postMessage({ channel: c.meetingsChannelId, text: m.text, blocks: m.blocks, unfurl_links: false }); } }, got.meeting, got.utterances);
    } catch (e) { console.error(JSON.stringify({ fathom: id, err: e instanceof Error ? e.message : String(e) })); }
  } }] : []), ...(c.recallWebhookSecret ? [{ path: "/recall/webhook", method: ["POST"], handler: async (req: any, res: any) => {
    let raw = ""; try { raw = await readBody(req); } catch { res.writeHead(413).end(); return; }
    if (!verifyWebhook(req.headers, raw, c.recallWebhookSecret)) { res.writeHead(401).end(); return; }
    res.writeHead(200).end("ok"); // answer first; the work happens after
    const id = String(req.headers["webhook-id"] ?? req.headers["svix-id"] ?? "");
    if (!db.firstSeen("recall:" + id)) return;
    try {
      const ev = JSON.parse(raw);
      if (!c.meetingsChannelId) return;
      if (ev.event === "transcript.failed") { await app.client.chat.postMessage({ channel: c.meetingsChannelId, text: "A meeting transcript failed to generate.", blocks: M.meetingFailed("a recent meeting").blocks }); return; }
      if (ev.event !== "transcript.done") return;
      const got = await fetchMeeting(c, ev);
      if (!got) return;
      await processMeeting({ db, claudeBin: c.claudeBin, post: async (m) => { await app.client.chat.postMessage({ channel: c.meetingsChannelId, text: m.text, blocks: m.blocks, unfurl_links: false }); } }, got.meeting, got.utterances);
    } catch (e) { console.error(JSON.stringify({ recall: id, err: e instanceof Error ? e.message : String(e) })); }
  } }] : [])],
  ...(process.env.SLACK_API_URL ? { clientOptions: { slackApiUrl: process.env.SLACK_API_URL } } : {}) });

// Attachments live in memory only until the job runs (they are re-downloaded from Slack, never stored on disk).
const pending = new Map<string, { urls: string[]; quiet: boolean; ts: string; channel: string }>();

/** Emoji on the person's own message show that the bot received it (👀), then how it ended. Needs reactions:write; harmless if missing. */
const react = (channel: string, ts: string, add: string | null, remove?: string) => (async () => {
  if (remove) await app.client.reactions.remove({ channel, timestamp: ts, name: remove }).catch(() => {});
  if (add) await app.client.reactions.add({ channel, timestamp: ts, name: add }).catch(() => {});
})();
/** "*" means everyone in the (private) channel. Used for both requesters and approvers. */
const canRequest = (list: string[], id: string) => list.includes("*") || list.includes(id);

const notifier: Notifier = {
  async status(job: Job, m: Msg) {
    // Always send blocks: updating with text only would leave old buttons on the card.
    if (job.message_ts) { await app.client.chat.update({ channel: job.channel, ts: job.message_ts, text: m.text, blocks: m.blocks }); return job.message_ts; }
    const r = await app.client.chat.postMessage({ channel: job.channel, thread_ts: job.thread_ts, text: m.text, blocks: m.blocks, unfurl_links: false });
    db.update(job.id, { message_ts: r.ts! });
    job.message_ts = r.ts!;
    return r.ts!;
  },
  async note(job: Job, m: Msg) { await app.client.chat.postMessage({ channel: job.channel, thread_ts: job.thread_ts, text: m.text, blocks: m.blocks }); },
  async upload(job: Job, data: Buffer, name: string, title: string) { await app.client.filesUploadV2({ channel_id: job.channel, thread_ts: job.thread_ts, file: data, filename: name, title }); },
  async remove(job: Job) { if (job.message_ts) await app.client.chat.delete({ channel: job.channel, ts: job.message_ts }).catch(() => {}); },
  async alert(m: Msg) { await app.client.chat.postMessage({ channel: c.channelId, text: m.text, blocks: m.blocks }); },
};

const modelBudget = makeLimiter(Number(process.env.MODEL_CALLS_PER_10_MIN ?? 20), 10 * 60_000);
let botUserId = "";

/** Earlier messages of the same thread, so a short answer ("female") still makes sense. */
async function threadContext(event: any): Promise<string> {
  if (!event.thread_ts || event.thread_ts === event.ts) return "";
  try {
    const r: any = await app.client.conversations.replies({ channel: event.channel, ts: event.thread_ts, limit: 12 });
    const lines = (r.messages ?? [])
      .filter((m: any) => m.ts !== event.ts)
      .map((m: any) => `${m.user === botUserId || m.bot_id ? "Bot" : "User"}: ${String(m.text ?? "").replace(/<@[A-Z0-9]+>/g, "").trim()}`)
      .filter((l: string) => l.length > 6);
    return lines.length ? `${lines.some((l: string) => l.startsWith("Bot:")) ? "(This thread is a conversation with the bot.)\n" : ""}EARLIER MESSAGES IN THIS THREAD:\n${lines.join("\n").slice(-1500)}\n\nLATEST MESSAGE:\n` : "";
  } catch { return ""; }
}

// One agent task at a time: the server is small, and two agents editing the same files would collide.
let agentChain: Promise<unknown> = Promise.resolve();
let agentWaiting = 0;
async function runAgentTask(channel: string, thread: string, user: string, task: string) {
  const post = (text: string) => app.client.chat.postMessage({ channel, thread_ts: thread, text, unfurl_links: false, unfurl_media: false });
  if (agentWaiting > 0) await post(`:hourglass_flowing_sand: ${agentWaiting} task${agentWaiting === 1 ? " is" : "s are"} ahead of this one. I'll start when it's done.`);
  agentWaiting++;
  agentChain = agentChain.then(async () => {
    const status: any = await post(":gear: Working on it with full access. I'll reply here when it's done.");
    db.audit(user, "agent_request", undefined, task.slice(0, 200));
    try {
      const url = process.env.AGENT_RUNNER_URL, token = process.env.AGENT_RUNNER_TOKEN;
      if (!url || !token) throw new AgentError("Agent mode is not set up on this server yet (no agent runner).");
      await refreshStaging(c); // the agent gets a fresh copy of the live website to edit
      const r = await callRunner(url, token, { prompt: task, sessionId: db.getAgentSession(thread), timeoutMs: Number(process.env.AGENT_TIMEOUT_MS ?? 15 * 60_000), syncSite: true });
      if (r.sessionId) db.setAgentSession(thread, r.sessionId);
      const safe = slackSafe(r.text);
      const parts = chunk(M.slackify(safe)); // the agent writes markdown; Slack needs its own flavour
      const table = M.withTable(safe); // a markdown table becomes a real Slack table
      let shown = false;
      if (table) shown = await app.client.chat.update({ channel, ts: status.ts, text: table.text, blocks: table.blocks } as any).then(() => true, () => false);
      if (!shown) await app.client.chat.update({ channel, ts: status.ts, text: parts[0] }).catch(() => post(parts[0]));
      for (const p of shown ? [] : parts.slice(1, 6)) await post(p);
      if (parts.length > 6) await post(`:scissors: The reply was long, so I stopped after ${6} parts.`);
      db.audit(user, "agent_done", undefined, slackSafe(r.text).slice(0, 200));
      // Website edits are never published by the agent: they become a private preview that a person approves.
      try { if (await submitAgentSiteChanges(c, db, notifier, { channel, thread, user, task })) await post(":eyes: The agent changed the website. Review the preview above and press *Approve and publish* if it looks right."); }
      catch (e) { await post(`:warning: I couldn't turn the website edits into a review: ${slackSafe(e instanceof Error ? e.message : String(e))}`); }
    } catch (e) {
      const err = e instanceof AgentError ? e : new AgentError(e instanceof Error ? e.message : String(e));
      db.audit(user, "agent_failed", undefined, err.message.slice(0, 200));
      const text = err.kind === "auth" ? ":warning: My Claude login ran out. An admin needs to renew it."
        : err.kind === "limit" ? ":warning: I've hit my usage limit for now. Please try again later."
        : err.kind === "timeout" ? `:warning: ${err.message} Say what to continue with in this thread.`
        : `:warning: That didn't work (${slackSafe(err.message)}).`;
      await app.client.chat.update({ channel, ts: status.ts, text }).catch(() => post(text));
    } finally { agentWaiting--; }
  }).catch((e) => console.error(JSON.stringify({ agent: e instanceof Error ? e.message : String(e) })));
}

/** One handler for @mentions and for plain messages in the channel. Plain messages stay silent unless they are real requests. */
async function handleRequest(event: any, eventId: string, implicit: boolean) {
  if (!db.firstSeen(eventId)) return; // Slack retry
  if (event.channel !== c.channelId) return;
  const user: string = event.user;
  const text: string = String(event.text ?? "").replace(/<@[A-Z0-9]+>/g, "").trim();
  const reply = (m: Msg | string) => app.client.chat.postMessage({ channel: event.channel, thread_ts: event.thread_ts ?? event.ts, unfurl_links: false, ...(typeof m === "string" ? { text: m } : { text: m.text, blocks: m.blocks }) });

  if (!canRequest(c.requesters, user)) {
    db.audit(user, "denied_request");
    if (implicit) return;
    return void (await reply(M.failed("You can't ask for changes yet. Ask an admin to add you to the list.")));
  }
  const cmd = text.toLowerCase();
  if (cmd === "pause" || cmd === "resume") {
    if (!canRequest(c.approvers, user)) return void (await reply(M.failed("Only approvers can do that.")));
    db.setPaused(cmd === "pause"); db.audit(user, cmd);
    return void (await reply(cmd === "pause" ? ":double_vertical_bar: Paused. I won't start any new changes until someone says `resume`." : ":arrow_forward: I'm back. You can send requests again."));
  }
  const hasFiles = !!(event.files?.length);
  const helpFor = () => M.help({ skills: enabledSkills().filter((n) => skillUsers(n).includes(user)), meetings: !!c.meetingsChannelId, agent: agentUsers().includes(user), agentFirst: process.env.AGENT_DEFAULT === "1" && agentUsers().includes(user) });
  if (!text && !hasFiles) return implicit ? undefined : void (await reply(helpFor()));
  const asksForHelp = text.length < 90 && /\b(what (can|do|else can) (you|u) (actually |really )?(do|offer)|what are you|how (does|do) (this|you|it) work|how do i use (you|this)|i'?m new|im new|your (features|abilities|capabilities))\b/i.test(text);
  if (/^(help|\?)$/i.test(text) || asksForHelp || (!implicit && /^(hi|hello|hey|start|getting started)$/i.test(text))) return void (await reply(helpFor()));
  if (db.paused) return implicit && isTrivial(text) ? undefined : void (await reply(":double_vertical_bar: I'm paused by an admin right now, so I'm not starting anything. Say `resume` to turn me back on."));

  // Agent mode: full Claude Code, named users only. Starts with "agent:"; replies in that thread continue the same session.
  const threadRoot: string = event.thread_ts ?? event.ts;
  // A thread the bot paused with a question ("what is Sarah's address?") continues the same kind of request, whatever words the answer uses.
  const inThread = event.thread_ts ? db.lastJobInThread(event.thread_ts) : undefined;
  const paused = !!inThread && (inThread.state === "awaiting_confirm" || !!inThread.error?.trim().endsWith("?"));
  // For named admins the agent is the default: every message is a task for the full agent, like talking to Claude Code. Undo, images and
  // follow-ups to the older step-by-step flow still use that flow; everything else (email, Drive, files, the site, ideas) is the agent.
  const agentFirst = process.env.AGENT_DEFAULT === "1" && agentUsers().includes(user) && !hasFiles && !paused && !/^\s*(undo|classic\s*:)/i.test(text) && !(implicit && isTrivial(text));
  if (AGENT_PREFIX.test(text) || (event.thread_ts && db.getAgentSession(event.thread_ts)) || agentFirst) {
    if (!agentUsers().includes(user)) {
      db.audit(user, "denied_agent");
      if (implicit) return;
      return void (await reply(M.failed("Agent mode is only for named admins. Ask an admin to add you.")));
    }
    if (!modelBudget()) return void (await reply(":hourglass_flowing_sand: I'm getting a lot of messages at once. Please wait a few minutes and try again."));
    void react(event.channel, event.ts, "eyes");
    return void runAgentTask(event.channel, threadRoot, user, stripAgentPrefix(text) || text);
  }

  if (implicit && !hasFiles && isTrivial(text)) return; // "ok", emoji: no reply and no model call
  if (!modelBudget()) return void (await reply(":hourglass_flowing_sand: I'm getting a lot of messages at once. Please wait a few minutes and try again."));
  const skill = paused && inThread!.skill !== "website" && !/^\s*\w+\s*:/.test(text) ? inThread!.skill : routeSkill(text.replace(/^\s*classic\s*:\s*/i, ""));
  if (skill !== "website" && !skillUsers(skill).includes(user)) {
    db.audit(user, "denied_skill:" + skill);
    if (implicit) return;
    return void (await reply(M.failed(`The ${skill} skill is only for named team members. Ask an admin to add you.`)));
  }
  void react(event.channel, event.ts, "eyes"); // seen: the bot has this message
  const id = newJobId();
  const urls: string[] = (event.files ?? []).filter((f: any) => /^image\//.test(f.mimetype ?? "")).slice(0, 10).map((f: any) => f.url_private_download ?? f.url_private);
  pending.set(id, { urls, quiet: implicit, ts: event.ts, channel: event.channel });
  const context = await threadContext(event);
  db.createJob({ id, channel: event.channel, thread_ts: event.thread_ts ?? event.ts, requester: user, text: (context + (text || "(see attached image)")), kind: "edit", skill });
  db.update(id, { files: JSON.stringify(urls) });
  db.audit(user, "request", id, text.slice(0, 200));
  void drain();
}

app.event("app_mention", async ({ event, body, ack }: any) => {
  if (ack) await ack();
  await handleRequest(event, body.event_id, false);
});

// A new person joins the channel: show them, privately, what the bot can do. (Needs the member_joined_channel event in the Slack app.)
app.event("member_joined_channel", async ({ event, ack }: any) => {
  if (ack) await ack();
  if (event.channel !== c.channelId || event.user === botUserId || !canRequest(c.requesters, event.user)) return;
  const h = M.help({ skills: enabledSkills().filter((n) => skillUsers(n).includes(event.user)), meetings: !!c.meetingsChannelId });
  await app.client.chat.postEphemeral({ channel: event.channel, user: event.user, text: h.text, blocks: h.blocks, unfurl_links: false } as any).catch(() => {});
});

// Every other message in the channel (no @mention needed). Messages that mention the bot are handled above.
app.message(async ({ message, body, ack }: any) => {
  if (ack) await ack();
  const m: any = message;
  if (m.channel !== c.channelId) return;
  if (m.bot_id || m.user === botUserId || !m.user) return;
  if (m.subtype && m.subtype !== "file_share") return;
  if (botUserId && String(m.text ?? "").includes(`<@${botUserId}>`)) return;
  if (/<@[A-Z0-9]+>/.test(String(m.text ?? ""))) return; // addressed to someone else
  await handleRequest(m, body.event_id, true);
});

/** Download and clean the images for a job straight from Slack (they are never kept on disk). */
async function loadAttachments(urls: string[]): Promise<Attachment[]> {
  return Promise.all(urls.map(async (u, i) => {
    const norm = await normalizeImage(await downloadSlackFile(u, c.slackBotToken));
    return { ...norm, name: `image-${i}` };
  }));
}

let draining = false;
async function drain() {
  if (draining) return;
  draining = true;
  try {
    for (let job = db.nextQueued(); job; job = db.nextQueued()) {
      const p = pending.get(job.id);
      pending.delete(job.id);
      let atts: Attachment[] = [];
      try {
        atts = await loadAttachments(p?.urls ?? []);
      } catch (e) {
        db.update(job.id, { state: "failed", error: String((e as Error).message).slice(0, 300) });
        await notifier.status(job, M.failed((e as Error).message));
        continue;
      }
      await runJob(c, db, notifier, job, atts, p?.quiet ?? false);
      if (p) { // how it ended, on the person's own message
        const after = db.getJob(job.id);
        const ended = after?.state === "failed" ? "x" : after?.error === "ignored (not a site request)" ? null : after?.state === "awaiting_confirm" ? "speech_balloon" : "white_check_mark";
        void react(p.channel, p.ts, ended, "eyes");
      }
    }
  } finally { draining = false; }
}

// Link buttons still send an interaction event; acknowledge it or Slack shows a warning icon.
app.action("open_preview", async ({ ack }: any) => { await ack(); });

// Confirm card and choice buttons ("Is this what you meant?" / "Which one do you mean?")
for (const action of ["confirm", "not_quite", "choose_0", "choose_1", "choose_2", "choose_3"]) {
  app.action(action, async ({ ack, body, action: a }: any) => {
    await ack();
    if (body.channel?.id !== c.channelId) return; // buttons only work in the bot's own channel
    const user: string = body.user.id;
    if (!canRequest(c.requesters, user)) return;
    try {
      if (action === "confirm") await confirm(c, db, notifier, a.value, user, loadAttachments);
      else if (action === "not_quite") await notQuite(db, notifier, a.value, user);
      else await choose(c, db, notifier, a.value, Number(action.slice(-1)), user, loadAttachments);
    } catch (e) { console.error(JSON.stringify({ action, err: e instanceof Error ? e.message : String(e) })); }
  });
}

for (const action of ["approve", "decline"] as const) {
  app.action(action, async ({ ack, body, action: a }: any) => {
    await ack();
    if (body.channel?.id !== c.channelId) return; // buttons only work in the bot's own channel
    const user: string = body.user.id;
    const id: string = a.value;
    const owner = db.getJob(id);
    const allowed = owner && owner.skill !== "website" ? skillUsers(owner.skill).includes(user) : canRequest(c.approvers, user); // email/Drive skills: named people only
    if (!allowed) {
      db.audit(user, "denied_" + action, id);
      return void (await app.client.chat.postEphemeral({ channel: body.channel.id, user, text: M.denied("Only approvers can approve or decline changes.") }));
    }
    db.audit(user, "button_" + action, id, `message_ts=${body.message?.ts ?? "?"} action_ts=${a.action_ts ?? "?"}`); // which click on which card, to trace any later question
    await (action === "approve" ? approve : decline)(c, db, notifier, id, user);
  });
}

// Health: if the Claude login expired, tell the channel once, before someone's request fails.
let lastHealthy = true;
async function health() {
  try {
    await runClaude(c.claudeBin, "Reply with the JSON {\"ops\":[]}", 60_000);
    lastHealthy = true;
  } catch (e) {
    if (lastHealthy) await notifier.alert(M.adminAlert(`Claude health check failed (${(e as Error).message}). Requests may fail until the login is renewed.`)).catch(() => {});
    lastHealthy = false;
  }
}

// After a restart, in-memory attachments are gone: fail jobs that were mid-flight instead of leaving them stuck.
for (const state of ["queued", "parsing"] as const) {
  for (const j of (db as any).stuck?.(state) ?? []) { db.update(j.id, { state: "failed", error: "restart" }); await notifier.status(j, M.failed("I restarted while working on this. Please send the request again.")).catch(() => {}); }
}

await app.start();
botUserId = String(((await app.client.auth.test()) as any).user_id ?? "");
console.log(`smail-slack-bot listening on :${c.port} (dryRun=${c.dryRun})`);
setInterval(health, 30 * 60_000).unref();
// Expire stale approvals (older than 24h) so previews and branches do not pile up.
setInterval(async () => {
  for (const j of db.awaiting()) if (Date.now() - j.created_at > 24 * 3600_000 && db.transition(j.id, "awaiting_approval", "expired")) {
    const { cleanup } = await import("./worker");
    await cleanup(c, db, j.id);
    await notifier.status(j, M.expired()).catch(() => {});
  }
  for (const j of db.waitingConfirm()) if (Date.now() - j.created_at > 2 * 3600_000 && db.transition(j.id, "awaiting_confirm", "expired")) {
    await notifier.status(j, M.expired()).catch(() => {});
  }
}, 15 * 60_000).unref();
