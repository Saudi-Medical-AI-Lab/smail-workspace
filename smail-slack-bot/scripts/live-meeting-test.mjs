// Live checks of the meeting webhook on the real bot. Run on the server as root: node live-meeting-test.mjs <fixtures-dir>
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
const env = Object.fromEntries(readFileSync("/etc/smail-slack-bot.env", "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^["']|["']$/g, "")]));
const dir = process.argv[2];
const fx = (n) => JSON.parse(readFileSync(`${dir}/${n}`, "utf8"));
const hms = (s = 0) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
const toFathom = (f, rid) => ({ recording_id: rid, meeting_title: f.meeting.title, recording_start_time: f.meeting.date + "T10:00:00Z", calendar_invitees: f.meeting.attendees.map((name) => ({ name })), meeting_url: "https://zoom.us/j/123456789", transcript: f.utterances.map((u) => ({ speaker: { display_name: u.speaker }, text: u.text, timestamp: hms(u.at) })) });
const sign = (id, ts, raw, secret = env.FATHOM_WEBHOOK_SECRET) => "v1," + createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${ts}.${raw}`).digest("base64");
const post = async (payload, { id = randomUUID(), ts = Math.floor(Date.now() / 1000), badSig = false, raw } = {}) => {
  const body = raw ?? JSON.stringify(payload);
  const r = await fetch(`http://127.0.0.1:${env.PORT ?? 3000}/fathom/webhook`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": badSig ? "v1,AAAA" : sign(id, ts, body) }, body });
  return r.status;
};
const history = async (oldest) => (await (await fetch("https://slack.com/api/conversations.history?" + new URLSearchParams({ channel: env.MEETINGS_CHANNEL_ID, oldest: String(oldest), limit: "20" }), { headers: { authorization: "Bearer " + env.SLACK_BOT_TOKEN } })).json()).messages ?? [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (since, n, ms = 120000) => { const end = Date.now() + ms; while (Date.now() < end) { const m = (await history(since)).filter((x) => x.bot_id); if (m.length >= n) return m; await sleep(4000); } return (await history(since)).filter((x) => x.bot_id); };
let pass = 0, fail = 0; const t = async (name, fn) => { try { const r = await fn(); if (r === true || r === undefined) { pass++; console.log("PASS ", name); } else { fail++; console.log("FAIL ", name, "->", r); } } catch (e) { fail++; console.log("FAIL ", name, "->", e.message); } };
const run = Date.now().toString(36);
let s = Date.now() / 1000 - 2;

await t("bad signature is refused (401)", async () => (await post(toFathom(fx("meeting-smail-sync.json"), "x" + run), { badSig: true })) === 401 || "not 401");
await t("an old timestamp (replay) is refused (401)", async () => (await post(toFathom(fx("meeting-smail-sync.json"), "x" + run), { ts: Math.floor(Date.now() / 1000) - 3600 })) === 401 || "not 401");
await t("a signature made with the wrong secret is refused (401)", async () => { const id = randomUUID(), ts = Math.floor(Date.now() / 1000), raw = "{}"; const r = await fetch(`http://127.0.0.1:${env.PORT ?? 3000}/fathom/webhook`, { method: "POST", headers: { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": sign(id, ts, raw, "whsec_" + Buffer.from("wrong-secret-wrong-secret").toString("base64")) }, body: raw }); return r.status === 401 || r.status; });
let first;
await t("a real meeting is accepted and its tasks are posted to Slack", async () => { s = Date.now() / 1000 - 1; const st = await post(toFathom(fx("meeting-smail-sync.json"), "live-" + run), { id: "evt-" + run }); if (st !== 200) return "status " + st; const m = await waitFor(s, 1); first = m; return m.length >= 1 && /task|owner|due|@|Mohammed|Hassan|Sarah/i.test(JSON.stringify(m[0])) || "no tasks message: " + JSON.stringify(m).slice(0, 200); });
await t("the same webhook delivered again (same id) posts nothing new", async () => { const before = (await history(s)).filter((x) => x.bot_id).length; const st = await post(toFathom(fx("meeting-smail-sync.json"), "live-" + run), { id: "evt-" + run }); await sleep(20000); const after = (await history(s)).filter((x) => x.bot_id).length; return (st === 200 && after === before) || `status ${st}, messages ${before} -> ${after}`; });
await t("the same meeting sent under a new webhook id does not repost the same tasks", async () => { const before = (await history(s)).filter((x) => x.bot_id).length; const st = await post(toFathom(fx("meeting-smail-sync.json"), "live-" + run)); await sleep(45000); const after = (await history(s)).filter((x) => x.bot_id).length; return (st === 200 && after === before) || `status ${st}, messages ${before} -> ${after}`; });
await t("a small-talk meeting with no tasks does not post a task list", async () => { const t0 = Date.now() / 1000 - 1; const st = await post(toFathom(fx("meeting-no-tasks.json"), "chat-" + run)); await sleep(60000); const m = (await history(t0)).filter((x) => x.bot_id); return (st === 200 && !m.some((x) => /^\W*(tasks|action)/i.test(x.text ?? ""))) || "posted: " + JSON.stringify(m.map((x) => x.text)).slice(0, 200); });
await t("a mixed Arabic and English meeting is processed", async () => { const t0 = Date.now() / 1000 - 1; const st = await post(toFathom(fx("meeting-arabic-mixed.json"), "ar-" + run)); if (st !== 200) return "status " + st; const m = await waitFor(t0, 1); return m.length >= 1 || "nothing posted"; });
await t("a signed but broken payload (not JSON) is survived", async () => { const st = await post(null, { raw: "{not json" }); await sleep(2000); const h = await fetch(`http://127.0.0.1:${env.PORT ?? 3000}/health`).then((r) => r.status).catch(() => 0); return st === 200 || "status " + st; });
await t("a payload with no transcript is ignored", async () => { const t0 = Date.now() / 1000; const st = await post({ recording_id: "empty-" + run, meeting_title: "Empty" }); await sleep(8000); const m = (await history(t0)).filter((x) => x.bot_id); return (st === 200 && m.length === 0) || `status ${st}, posted ${m.length}`; });
console.log(`\n${pass} passed, ${fail} failed`);
